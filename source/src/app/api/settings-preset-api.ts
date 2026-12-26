/**
 * app/api/settings-preset-api.ts — UI launcher, update config params, manual
 * table selection, deprecated/secured API preset stubs, Agent prompt templates
 * & context config, and template preset CRUD.
 *
 * Storage keys mirror the REAL runtime readers (Wave 2 domains + V2 UI):
 * - Agent per-control config (context + prompt segments):
 *   `sections.agentWorldbookControl` (fallback `plotSettings.agentWorldbookControl`),
 *   read by `agent-skill-engine` / `usePlotWorldbookAgentControl`.
 * - Agent global prompt-template defaults:
 *   `sections.agentPromptTemplateDefaults`.
 * - Manual table selection: `sections.manualUpdate`
 *   (`selectedKeys` / `hasSelection`), read by `useManualUpdate` and
 *   `triggerUpdate`. The legacy dead key `manualSelectedTables` is only a
 *   read-compat fallback and is removed on write.
 * - Chat-scoped template presets: `sections.chatTemplateOverrides[chatId]`,
 *   applied through `TableDomain.applyTemplateCatalog`.
 *
 * Zero global mutable state (instance overlays only), zero legacy imports.
 * ES2020-compatible for both root `tsconfig.json` and `tsconfig.vnext.json`.
 */

import { getSortedSheets, isSheetKey, type TableCatalog, type TableRow, type TableSheet } from '../../core/table-model';
import { DEFAULT_TABLE_TEMPLATE_JSON } from '../../domain/settings/default-table-template';
import { normalizeTemplatePreset, resolveActiveTemplateJson } from '../../domain/settings/template-preset-manager';
import type { AiChatMessage } from '../../domain/contracts';
import {
  buildDefaultAgentDecisionPromptSegments,
  buildDefaultAgentSkillifyPromptSegments,
} from '../../domain/worldbook/agent-skill-engine';
import type { PublicApiMethod, UdbAppServices, UiLauncherHooks } from '../contracts';
import {
  applyTemplateCatalogToTable,
  createMinimalCatalogFromRaw,
  deepClonePlainValue,
  isPlainRecord,
  logPublicApiError,
  resolvePersistedManualSelection,
  validateTemplateCatalogObject,
  type ManualSelectionState,
  type PublicApiSharedState,
} from './helpers';

const AGENT_CONTROL_SECTION = 'agentWorldbookControl';
const AGENT_TEMPLATE_DEFAULTS_SECTION = 'agentPromptTemplateDefaults';
const MANUAL_UPDATE_SECTION = 'manualUpdate';
const MANUAL_SELECTION_LEGACY_SECTION = 'manualSelectedTables';
const CHAT_TEMPLATE_OVERRIDES_SECTION = 'chatTemplateOverrides';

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

interface ControlPatch {
  readonly contextSettings?: AgentContextSettingsDto;
  readonly contextSettingsConfigured?: boolean;
  readonly agentDecisionPromptSegments?: AgentPromptSegmentDto[];
  readonly agentSkillifyPromptSegments?: AgentPromptSegmentDto[];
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

function toSegmentDtos(messages: readonly AiChatMessage[]): AgentPromptSegmentDto[] {
  return messages.map(message => ({
    role: message.role,
    content: message.content,
    deletable: false,
  }));
}

function createDefaultDecisionSegments(): AgentPromptSegmentDto[] {
  return toSegmentDtos(buildDefaultAgentDecisionPromptSegments());
}

function createDefaultSkillifySegments(): AgentPromptSegmentDto[] {
  return toSegmentDtos(buildDefaultAgentSkillifyPromptSegments());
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

/**
 * Resolves prompt segments along the same candidate chain the agent engine
 * uses (`readControlConfig`): control-section canonical key, historic engine
 * key, nested `promptTemplates`, global template defaults, then legacy
 * `plotSettings.agentPromptTemplates`. First non-empty normalized list wins;
 * otherwise the engine's built-in defaults are returned.
 */
function resolveSegmentList(
  candidates: readonly unknown[],
  fallback: readonly AgentPromptSegmentDto[],
): AgentPromptSegmentDto[] {
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const normalized = normalizePromptSegmentList(candidate, []);
    const usable = normalized.filter(seg => seg.content.trim().length > 0 || seg.deletable === false);
    if (usable.length > 0) return usable;
  }
  return fallback.map(seg => ({ ...seg }));
}

function cloneSegments(segments: readonly AgentPromptSegmentDto[]): AgentPromptSegmentDto[] {
  return segments.map(seg => ({ ...seg }));
}

function normalizeScope(scope: unknown): 'global' | 'chat' {
  const lowered = String(scope ?? '').trim().toLowerCase();
  return lowered === 'chat' ? 'chat' : 'global';
}

function parseTemplateCatalogJson(jsonText: string): TableCatalog | null {
  if (!jsonText || !jsonText.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (!isPlainRecord(parsed)) return null;
    return createMinimalCatalogFromRaw(parsed);
  } catch {
    return null;
  }
}

// ─── Template import data modes (PR-32, master `template-data-mode`) ────────

type TemplateImportDataMode = 'replace' | 'merge' | 'seed';
type TemplateMergeConflictPolicy = 'keep-current' | 'template-wins' | 'reject';

interface TemplateDeduplicationEntry {
  readonly sheetKey: string;
  readonly sheetName: string;
  readonly removedCount: number;
  readonly rowIds: string[];
}

interface TemplateMergeConflict {
  readonly sheetKey: string;
  readonly sheetName: string;
  readonly rowId: string;
  readonly policy: TemplateMergeConflictPolicy;
}

function normalizeImportDataMode(raw: unknown): TemplateImportDataMode | null {
  return raw === 'replace' || raw === 'merge' || raw === 'seed' ? raw : null;
}

function normalizeConflictPolicy(raw: unknown): TemplateMergeConflictPolicy {
  return raw === 'template-wins' || raw === 'reject' ? raw : 'keep-current';
}

function catalogHasDataRows(catalog: TableCatalog | null): boolean {
  if (!catalog) return false;
  return getSortedSheets(catalog).some(({ sheet }) => {
    const contentRows = Array.isArray(sheet.content) ? sheet.content.length : 0;
    const seedRows = Array.isArray(sheet.seedRows) ? sheet.seedRows.length : 0;
    return contentRows > 1 || seedRows > 0;
  });
}

/**
 * Cross-source deduplication (master `normalizeTemplateRowIds_ACU` with
 * `deduplicateIdenticalCrossSourceRows`): seed rows identical to content
 * rows are removed from `seedRows` (content wins), with a structured audit.
 * Mutates the freshly cloned raw template object.
 */
function deduplicateSeedRows(raw: Record<string, unknown>): TemplateDeduplicationEntry[] {
  const deduplication: TemplateDeduplicationEntry[] = [];
  for (const key of Object.keys(raw)) {
    if (!isSheetKey(key)) continue;
    const sheet = raw[key];
    if (!isPlainRecord(sheet)) continue;
    const content = Array.isArray(sheet['content']) ? sheet['content'] : [];
    const seedRows = Array.isArray(sheet['seedRows']) ? sheet['seedRows'] : null;
    if (!seedRows || seedRows.length === 0) continue;
    const contentKeys = new Set(content.slice(1).map(row => JSON.stringify(row)));
    const removed = seedRows.filter(row => contentKeys.has(JSON.stringify(row)));
    if (removed.length === 0) continue;
    sheet['seedRows'] = seedRows.filter(row => !contentKeys.has(JSON.stringify(row)));
    deduplication.push({
      sheetKey: key,
      sheetName: typeof sheet['name'] === 'string' && sheet['name'].trim() ? sheet['name'] : key,
      removedCount: removed.length,
      rowIds: removed.map(row => (Array.isArray(row) ? String(row[0] ?? '') : '')),
    });
  }
  return deduplication;
}

/** Seed mode: template content rows become guide seed rows; runtime stays header-only. */
function toSeedCatalog(catalog: TableCatalog): TableCatalog {
  const cloned = deepClonePlainValue(catalog);
  for (const { sheetKey } of getSortedSheets(cloned)) {
    const sheet = cloned[sheetKey] as TableSheet;
    if (!sheet || !Array.isArray(sheet.content) || sheet.content.length <= 1) continue;
    const header = sheet.content[0]!;
    const dataRows = sheet.content.slice(1);
    sheet.seedRows = [...(Array.isArray(sheet.seedRows) ? sheet.seedRows : []), ...dataRows];
    sheet.content = [header];
  }
  return cloned;
}

function headerIndexByName(headers: readonly unknown[], name: unknown): number {
  const target = name === null || name === undefined ? '' : String(name);
  for (let i = 0; i < headers.length; i += 1) {
    const header = headers[i];
    const text = header === null || header === undefined ? '' : String(header);
    if (text === target) return i;
  }
  return -1;
}

/**
 * Merge mode: template rows are merged into current runtime rows by row_id
 * identity. Conflicts follow `conflictPolicy` (keep-current default,
 * template-wins overwrites, reject is reported to the caller pre-write).
 */
function buildMergedTemplateCatalog(
  templateCatalog: TableCatalog,
  currentCatalog: TableCatalog | null,
  conflictPolicy: TemplateMergeConflictPolicy,
): { catalog: TableCatalog; conflicts: TemplateMergeConflict[] } {
  const conflicts: TemplateMergeConflict[] = [];
  const result: TableCatalog = { mate: deepClonePlainValue(templateCatalog.mate) };
  const claimed = new Set<string>();
  const currentSheets = currentCatalog ? getSortedSheets(currentCatalog) : [];
  for (const { sheetKey, sheet: tplSheet } of getSortedSheets(templateCatalog)) {
    const tplHeaders = Array.isArray(tplSheet.content[0]) ? tplSheet.content[0]! : ['row_id'];
    let matched: { sheetKey: string; sheet: TableSheet } | null = null;
    const direct = currentSheets.find(entry => entry.sheetKey === sheetKey && !claimed.has(entry.sheetKey));
    if (direct) {
      matched = direct;
    } else {
      const byName = currentSheets.find(entry => entry.sheet.name === tplSheet.name && !claimed.has(entry.sheetKey));
      if (byName) matched = byName;
    }
    if (matched) claimed.add(matched.sheetKey);

    const rows: TableRow[] = [];
    const rowIndexById = new Map<string, number>();
    if (matched) {
      const curHeaders = Array.isArray(matched.sheet.content[0]) ? matched.sheet.content[0]! : ['row_id'];
      for (const row of matched.sheet.content.slice(1)) {
        const aligned: TableRow = tplHeaders.map((header, idx) => {
          if (idx === 0) return row[0] ?? null;
          const srcIdx = headerIndexByName(curHeaders, header);
          return srcIdx >= 0 ? (row[srcIdx] ?? null) : null;
        });
        const rowIdKey = String(row[0] ?? '').trim();
        if (rowIdKey) rowIndexById.set(rowIdKey, rows.length);
        rows.push(aligned);
      }
    }
    for (const tplRow of tplSheet.content.slice(1)) {
      const cells: TableRow = tplHeaders.map((_, idx) => tplRow[idx] ?? null);
      const rowIdKey = String(tplRow[0] ?? '').trim();
      const existingIdx = rowIdKey ? rowIndexById.get(rowIdKey) : undefined;
      if (rowIdKey && existingIdx !== undefined) {
        conflicts.push({ sheetKey, sheetName: tplSheet.name, rowId: rowIdKey, policy: conflictPolicy });
        if (conflictPolicy === 'template-wins') {
          const existingRow = rows[existingIdx]!;
          cells[0] = existingRow[0] ?? null;
          rows[existingIdx] = cells;
        }
        continue;
      }
      if (rowIdKey) rowIndexById.set(rowIdKey, rows.length);
      rows.push(cells);
    }
    const mergedSheet = deepClonePlainValue(tplSheet);
    mergedSheet.content = [tplHeaders.slice(), ...rows];
    delete mergedSheet.seedRows;
    result[sheetKey] = mergedSheet;
  }
  return { catalog: result, conflicts };
}

interface AutoFillPatch {
  floorThreshold?: number;
  updateFrequency?: number;
  batchSize?: number;
  tokenThreshold?: number;
  minResponseLength?: number;
}

export function createSettingsPresetApi(
  services: UdbAppServices,
  getUiLauncher: () => UiLauncherHooks | undefined,
  triggerUpdate: () => Promise<boolean>,
  sharedState?: PublicApiSharedState,
): Record<string, PublicApiMethod> {
  // Instance-scoped overlays so sync setter -> immediate sync getter reflects
  // writes cleanly while the settings write queue flushes. On write failure
  // the overlay is dropped (rollback to persisted value) and the error logged.
  let pendingManualSelection: ManualSelectionState | null = null;
  let manualSelectionSeq = 0;
  if (sharedState && !sharedState.manualSelection) {
    sharedState.manualSelection = null;
  }
  let pendingGlobalTemplates: AgentPromptTemplatesDto | null = null;
  let globalTemplatesSeq = 0;
  let pendingAutoFill: AutoFillPatch | null = null;
  let autoFillSeq = 0;

  const trackWrite = (
    promise: Promise<boolean | { readonly ok: boolean; readonly error?: string }>,
    method: string,
    onDone: (ok: boolean) => void,
  ): void => {
    void promise
      .then(res => {
        const ok = typeof res === 'boolean' ? res : res.ok;
        if (!ok) {
          logPublicApiError(method, typeof res === 'boolean' ? 'settings write failed' : (res.error ?? 'settings write failed'));
        }
        onDone(ok);
      })
      .catch(error => {
        logPublicApiError(method, error);
        onDone(false);
      });
  };

  const readAgentControlRaw = (): Record<string, unknown> => {
    const sections = services.settings.getActiveProfile().sections;
    const primary = sections[AGENT_CONTROL_SECTION];
    if (isPlainRecord(primary)) return primary;
    const plotSettings = sections['plotSettings'];
    if (isPlainRecord(plotSettings) && isPlainRecord(plotSettings['agentWorldbookControl'])) {
      return plotSettings['agentWorldbookControl'];
    }
    return {};
  };

  const readAgentGlobalDefaultsRaw = (): Record<string, unknown> => {
    const raw = services.settings.getActiveProfile().sections[AGENT_TEMPLATE_DEFAULTS_SECTION];
    return isPlainRecord(raw) ? raw : {};
  };

  const readResolvedAgentConfig = (): AgentPromptConfigDto => {
    const control = readAgentControlRaw();
    const persistedGlobalDefaults = readAgentGlobalDefaultsRaw();
    const prompts = isPlainRecord(control['promptTemplates']) ? control['promptTemplates'] : {};
    const plotSettingsRaw = services.settings.getActiveProfile().sections['plotSettings'];
    const legacyTemplates = isPlainRecord(plotSettingsRaw) && isPlainRecord(plotSettingsRaw['agentPromptTemplates'])
      ? plotSettingsRaw['agentPromptTemplates']
      : {};

    const globalDecision = pendingGlobalTemplates
      ? pendingGlobalTemplates.agentDecisionPromptSegments
      : persistedGlobalDefaults['agentDecisionPromptSegments'] ?? persistedGlobalDefaults['decision'];
    const globalSkillify = pendingGlobalTemplates
      ? pendingGlobalTemplates.agentSkillifyPromptSegments
      : persistedGlobalDefaults['agentSkillifyPromptSegments'] ?? persistedGlobalDefaults['skillify'];

    const persistedDecision = resolveSegmentList(
      [
        control['agentDecisionPromptSegments'],
        control['decisionPromptSegments'],
        prompts['decision'],
        prompts['agentDecisionPromptSegments'],
        globalDecision,
        legacyTemplates['agentDecisionPromptSegments'],
        legacyTemplates['decision'],
      ],
      createDefaultDecisionSegments(),
    );
    const persistedSkillify = resolveSegmentList(
      [
        control['agentSkillifyPromptSegments'],
        control['skillifyPromptSegments'],
        prompts['skillify'],
        prompts['agentSkillifyPromptSegments'],
        globalSkillify,
        legacyTemplates['agentSkillifyPromptSegments'],
        legacyTemplates['skillify'],
      ],
      createDefaultSkillifySegments(),
    );

    return {
      contextSettings: normalizeContextSettings(control['contextSettings']),
      agentDecisionPromptSegments: persistedDecision,
      agentSkillifyPromptSegments: persistedSkillify,
    };
  };

  const readGlobalPromptTemplates = (): AgentPromptTemplatesDto => {
    if (pendingGlobalTemplates) {
      return {
        agentDecisionPromptSegments: cloneSegments(pendingGlobalTemplates.agentDecisionPromptSegments),
        agentSkillifyPromptSegments: cloneSegments(pendingGlobalTemplates.agentSkillifyPromptSegments),
      };
    }
    const globalDefaults = readAgentGlobalDefaultsRaw();
    return {
      agentDecisionPromptSegments: resolveSegmentList(
        [globalDefaults['agentDecisionPromptSegments'], globalDefaults['decision']],
        createDefaultDecisionSegments(),
      ),
      agentSkillifyPromptSegments: resolveSegmentList(
        [globalDefaults['agentSkillifyPromptSegments'], globalDefaults['skillify']],
        createDefaultSkillifySegments(),
      ),
    };
  };

  const writeAgentControlPatch = async (patch: ControlPatch): Promise<boolean> => {
    const isolationCode = services.settings.getActiveIsolationCode();
    try {
      const res = await services.settings.withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        const existing = profile.sections[AGENT_CONTROL_SECTION];
        const base = isPlainRecord(existing) ? { ...existing } : {};
        if (patch.contextSettings) {
          base['contextSettings'] = deepClonePlainValue(patch.contextSettings);
        }
        if (patch.contextSettingsConfigured !== undefined) {
          base['contextSettingsConfigured'] = patch.contextSettingsConfigured;
        }
        if (patch.agentDecisionPromptSegments) {
          base['agentDecisionPromptSegments'] = deepClonePlainValue(patch.agentDecisionPromptSegments);
        }
        if (patch.agentSkillifyPromptSegments) {
          base['agentSkillifyPromptSegments'] = deepClonePlainValue(patch.agentSkillifyPromptSegments);
        }
        profile.sections[AGENT_CONTROL_SECTION] = base;
      });
      if (!res.ok) {
        logPublicApiError('writeAgentWorldbookControl', res.error ?? 'settings write failed');
      }
      return res.ok;
    } catch (error) {
      logPublicApiError('writeAgentWorldbookControl', error);
      return false;
    }
  };

  const writeGlobalPromptTemplates = async (templates: AgentPromptTemplatesDto): Promise<boolean> => {
    const isolationCode = services.settings.getActiveIsolationCode();
    try {
      const res = await services.settings.withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        const existing = profile.sections[AGENT_TEMPLATE_DEFAULTS_SECTION];
        const base = isPlainRecord(existing) ? { ...existing } : {};
        base['agentDecisionPromptSegments'] = deepClonePlainValue(templates.agentDecisionPromptSegments);
        base['agentSkillifyPromptSegments'] = deepClonePlainValue(templates.agentSkillifyPromptSegments);
        profile.sections[AGENT_TEMPLATE_DEFAULTS_SECTION] = base;
      });
      if (!res.ok) {
        logPublicApiError('writeAgentPromptTemplateDefaults', res.error ?? 'settings write failed');
      }
      return res.ok;
    } catch (error) {
      logPublicApiError('writeAgentPromptTemplateDefaults', error);
      return false;
    }
  };

  const writeGlobalPromptTemplatesSync = (templates: AgentPromptTemplatesDto): void => {
    const seq = ++globalTemplatesSeq;
    pendingGlobalTemplates = templates;
    trackWrite(writeGlobalPromptTemplates(templates), 'writeAgentPromptTemplateDefaults', () => {
      if (globalTemplatesSeq === seq) {
        pendingGlobalTemplates = null;
      }
    });
  };

  const readManualSelection = (): ManualSelectionState => {
    if (sharedState?.manualSelection) {
      return {
        selectedTables: sharedState.manualSelection.selectedTables.slice(),
        hasManualSelection: sharedState.manualSelection.hasManualSelection,
      };
    }
    if (pendingManualSelection) {
      return {
        selectedTables: pendingManualSelection.selectedTables.slice(),
        hasManualSelection: pendingManualSelection.hasManualSelection,
      };
    }
    return resolvePersistedManualSelection(services);
  };

  /**
   * PR-39: awaits the settings write and reports its real outcome. The
   * synchronous overlay is installed before the first await (so an
   * immediate getter reflects the write); on failure the overlay is
   * dropped, rolling the visible selection back to the persisted value.
   */
  const writeManualSelection = async (next: ManualSelectionState): Promise<boolean> => {
    const seq = ++manualSelectionSeq;
    const isolationCode = services.settings.getActiveIsolationCode();
    pendingManualSelection = next;
    if (sharedState) {
      sharedState.manualSelection = next;
    }
    let ok = false;
    try {
      const res = await services.settings.withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        const existing = profile.sections[MANUAL_UPDATE_SECTION];
        const base = isPlainRecord(existing) ? { ...existing } : {};
        base['selectedKeys'] = next.selectedTables.slice();
        base['hasSelection'] = next.hasManualSelection;
        profile.sections[MANUAL_UPDATE_SECTION] = base;
        delete profile.sections[MANUAL_SELECTION_LEGACY_SECTION];
      });
      ok = res.ok;
      if (!res.ok) {
        logPublicApiError('setManualSelectedTables', res.error ?? 'settings write failed');
      }
    } catch (error) {
      logPublicApiError('setManualSelectedTables', error);
      ok = false;
    }
    if (manualSelectionSeq === seq) {
      pendingManualSelection = null;
      if (sharedState && sharedState.manualSelection === next) {
        sharedState.manualSelection = null;
      }
    }
    return ok;
  };

  const computeTemplateBlockers = (
    templateCatalog: TableCatalog,
  ): string[] => {
    const current = services.table.getCatalog();
    if (!current) return [];
    const blockers: string[] = [];
    const templateSheets = getSortedSheets(templateCatalog);
    const templateByKey = new Map<string, { name: string; headers: readonly unknown[] }>();
    for (const entry of templateSheets) {
      templateByKey.set(entry.sheetKey, {
        name: entry.sheet.name,
        headers: entry.sheet.content[0] ?? [],
      });
    }
    const claimedKeys = new Set<string>();
    for (const { sheetKey, sheet } of getSortedSheets(current)) {
      let matched: { sheetKey: string; name: string; headers: readonly unknown[] } | undefined;
      const direct = templateByKey.get(sheetKey);
      if (direct && !claimedKeys.has(sheetKey)) {
        matched = { sheetKey, ...direct };
      } else {
        const byName = templateSheets.find(
          entry => !claimedKeys.has(entry.sheetKey) && entry.sheet.name === sheet.name,
        );
        if (byName) {
          matched = {
            sheetKey: byName.sheetKey,
            name: byName.sheet.name,
            headers: byName.sheet.content[0] ?? [],
          };
        }
      }
      if (!matched) {
        blockers.push(`删除表格：${sheet.name} (${sheetKey})`);
        continue;
      }
      claimedKeys.add(matched.sheetKey);
      const templateHeaderNames = new Set(
        matched.headers.slice(1).map(header => (header === null || header === undefined ? '' : String(header))),
      );
      const currentHeaders = sheet.content[0] ?? [];
      for (let i = 1; i < currentHeaders.length; i += 1) {
        const header = currentHeaders[i];
        const name = header === null || header === undefined ? '' : String(header);
        if (name && !templateHeaderNames.has(name)) {
          blockers.push(`删除列：${sheet.name}.${name}`);
        }
      }
    }
    return blockers;
  };

  const switchTemplatePresetImpl = async (
    presetName: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>> => {
    const opts = isPlainRecord(options) ? options : {};
    const scope = normalizeScope(opts['scope']);
    const destructiveChangeConfirmed = opts['destructiveChangeConfirmed'] === true;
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

    const templateJson = name
      ? (snapshot.templatePresets[name]?.templateJson ?? '')
      : DEFAULT_TABLE_TEMPLATE_JSON;
    const templateCatalog = parseTemplateCatalogJson(templateJson);

    if (templateCatalog && services.table.isSqlReadReady()) {
      const blockers = computeTemplateBlockers(templateCatalog);
      if (blockers.length > 0 && !destructiveChangeConfirmed) {
        return {
          success: false,
          scope,
          message: `模板变更会删除现有表或列：\n${blockers.join('\n')}`,
          blockers,
          destructiveChangeConfirmed: false,
        };
      }
    }

    const isolationCode = services.settings.getActiveIsolationCode();
    const chatId = services.host.getChatId()?.trim() ?? '';
    if (scope === 'chat') {
      const chat = services.host.getChat();
      if (!Array.isArray(chat) || chat.length === 0 || !chatId) {
        return {
          success: false,
          scope,
          message: 'No active chat message to attach chat-scoped template preset.',
          error: 'empty_chat',
        };
      }
      const writeResult = await services.settings.withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (!profile) return;
        const current = profile.sections[CHAT_TEMPLATE_OVERRIDES_SECTION];
        const map = isPlainRecord(current) ? { ...current } : {};
        map[chatId] = name;
        profile.sections[CHAT_TEMPLATE_OVERRIDES_SECTION] = map;
      });
      if (!writeResult.ok) {
        return {
          success: false,
          scope,
          message: writeResult.error ?? `Failed to bind chat template preset: ${displayName}`,
          error: writeResult.error ?? 'write_failed',
        };
      }
    } else {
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
    }

    let applied = false;
    if (templateCatalog) {
      applied = await applyTemplateCatalogToTable(services, templateCatalog, true);
      if (!applied) {
        logPublicApiError(
          'switchTemplatePreset',
          'Template preset saved but runtime application was unavailable.',
        );
      }
    }

    return {
      success: true,
      scope,
      message:
        scope === 'chat'
          ? `当前聊天模板预设已切换：${displayName}`
          : `全局模板预设已切换：${displayName}`,
      runtimeReady: services.table.isSqlReadReady(),
      ...(applied ? {} : { warning: '模板预设已保存，但运行时尚未应用（运行时未就绪）。' }),
    };
  };

  return {
    // ── UI Launcher ─────────────────────────────────────────────────────────
    async openVisualizer(): Promise<boolean> {
      const launcher = getUiLauncher();
      if (!launcher?.openVisualizer) return false;
      try {
        // PR-39 (master surface contract): propagate the launcher's real
        // boolean — an explicit `false` (e.g. close-guard refusal) is a
        // failure, while legacy void hooks still count as success.
        const result: unknown = await launcher.openVisualizer();
        return result !== false;
      } catch (error) {
        logPublicApiError('openVisualizer', error);
        return false;
      }
    },

    async openSettings(pageId?: unknown): Promise<boolean> {
      const launcher = getUiLauncher();
      if (!launcher?.openSettings) return false;
      try {
        const result: unknown = await launcher.openSettings(typeof pageId === 'string' ? pageId : undefined);
        return result !== false;
      } catch (error) {
        logPublicApiError('openSettings', error);
        return false;
      }
    },

    async manualUpdate(): Promise<boolean> {
      try {
        return await triggerUpdate();
      } catch (error) {
        logPublicApiError('manualUpdate', error);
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
      const pending = pendingAutoFill;
      return {
        autoUpdateThreshold: pending?.floorThreshold ?? autoFill.floorThreshold,
        autoUpdateFrequency: pending?.updateFrequency ?? autoFill.updateFrequency,
        updateBatchSize: pending?.batchSize ?? autoFill.batchSize,
        autoUpdateTokenThreshold: pending?.tokenThreshold ?? autoFill.tokenThreshold,
        tableFillMinResponseLength: pending?.minResponseLength ?? autoFill.minResponseLength,
      };
    },

    async setUpdateConfigParams(params: unknown): Promise<boolean> {
      if (!isPlainRecord(params)) return false;
      const isolationCode = services.settings.getActiveIsolationCode();

      const patch: AutoFillPatch = {};
      if (typeof params['autoUpdateThreshold'] === 'number' && Number.isFinite(params['autoUpdateThreshold']) && params['autoUpdateThreshold'] >= 0) {
        patch.floorThreshold = Math.floor(params['autoUpdateThreshold'] as number);
      }
      if (typeof params['autoUpdateFrequency'] === 'number' && Number.isFinite(params['autoUpdateFrequency']) && params['autoUpdateFrequency'] >= 1) {
        patch.updateFrequency = Math.floor(params['autoUpdateFrequency'] as number);
      }
      if (typeof params['updateBatchSize'] === 'number' && Number.isFinite(params['updateBatchSize']) && params['updateBatchSize'] >= 1) {
        patch.batchSize = Math.floor(params['updateBatchSize'] as number);
      }
      if (typeof params['autoUpdateTokenThreshold'] === 'number' && Number.isFinite(params['autoUpdateTokenThreshold']) && params['autoUpdateTokenThreshold'] >= 0) {
        patch.tokenThreshold = Math.floor(params['autoUpdateTokenThreshold'] as number);
      }
      if (typeof params['tableFillMinResponseLength'] === 'number' && Number.isFinite(params['tableFillMinResponseLength']) && params['tableFillMinResponseLength'] >= 0) {
        patch.minResponseLength = Math.floor(params['tableFillMinResponseLength'] as number);
      }
      if (Object.keys(patch).length === 0) return true;

      // PR-39: install the optimistic overlay synchronously, then await the
      // real settings write. Failure drops the overlay (rollback to the
      // persisted values) and returns false instead of unconditional true.
      const seq = ++autoFillSeq;
      pendingAutoFill = { ...(pendingAutoFill ?? {}), ...patch };
      let ok = false;
      try {
        const res = await services.settings.withWrite(draft => {
          const profile = draft.profiles[isolationCode];
          if (!profile) return;
          if (patch.floorThreshold !== undefined) profile.autoFill.floorThreshold = patch.floorThreshold;
          if (patch.updateFrequency !== undefined) profile.autoFill.updateFrequency = patch.updateFrequency;
          if (patch.batchSize !== undefined) profile.autoFill.batchSize = patch.batchSize;
          if (patch.tokenThreshold !== undefined) profile.autoFill.tokenThreshold = patch.tokenThreshold;
          if (patch.minResponseLength !== undefined) profile.autoFill.minResponseLength = patch.minResponseLength;
        });
        ok = res.ok;
        if (!res.ok) {
          logPublicApiError('setUpdateConfigParams', res.error ?? 'settings write failed');
        }
      } catch (error) {
        logPublicApiError('setUpdateConfigParams', error);
        ok = false;
      }
      if (autoFillSeq === seq) {
        pendingAutoFill = null;
      }
      return ok;
    },

    // ── Manual Selected Tables ──────────────────────────────────────────────
    getManualSelectedTables(): ManualSelectionState {
      return readManualSelection();
    },

    async setManualSelectedTables(sheetKeys: unknown): Promise<boolean> {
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
      return writeManualSelection({
        selectedTables: validKeys,
        hasManualSelection: true,
      });
    },

    async clearManualSelectedTables(): Promise<boolean> {
      return writeManualSelection({
        selectedTables: [],
        hasManualSelection: false,
      });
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
    // Per-control keys live in `sections.agentWorldbookControl` (the section
    // the agent engine and the Agent UI actually read); global template
    // defaults live in `sections.agentPromptTemplateDefaults`.
    async getAgentPromptConfig(): Promise<AgentPromptConfigDto> {
      return readResolvedAgentConfig();
    },

    getAgentPromptTemplates(): AgentPromptTemplatesDto {
      return readGlobalPromptTemplates();
    },

    setAgentPromptTemplates(templates: unknown): boolean {
      if (!isPlainRecord(templates)) return false;
      if (
        !Array.isArray(templates['agentDecisionPromptSegments']) ||
        !Array.isArray(templates['agentSkillifyPromptSegments'])
      ) {
        return false;
      }
      writeGlobalPromptTemplatesSync({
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
      writeGlobalPromptTemplatesSync({
        agentDecisionPromptSegments: createDefaultDecisionSegments(),
        agentSkillifyPromptSegments: createDefaultSkillifySegments(),
      });
      return true;
    },

    async getAgentContextSettings(): Promise<AgentContextSettingsDto> {
      return readResolvedAgentConfig().contextSettings;
    },

    async setAgentContextSettings(patch: unknown): Promise<boolean> {
      if (!isPlainRecord(patch)) return false;
      const current = readResolvedAgentConfig();
      const nextBase: Record<keyof AgentContextSettingsDto, number> = {
        ...current.contextSettings,
      };
      for (const key of Object.keys(nextBase) as (keyof AgentContextSettingsDto)[]) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
        const num = Number(patch[key]);
        if (!Number.isFinite(num) || num < AGENT_CONTEXT_MIN_LIMITS[key]) return false;
        nextBase[key] = Math.trunc(num);
      }
      return writeAgentControlPatch({
        contextSettings: normalizeContextSettings(nextBase),
        contextSettingsConfigured: true,
      });
    },

    async resetAgentContextSettings(): Promise<boolean> {
      return writeAgentControlPatch({
        contextSettings: createDefaultAgentContextSettings(),
        contextSettingsConfigured: true,
      });
    },

    async getAgentDecisionPromptSegments(): Promise<AgentPromptSegmentDto[]> {
      return readResolvedAgentConfig().agentDecisionPromptSegments;
    },

    async setAgentDecisionPromptSegments(segments: unknown): Promise<boolean> {
      if (!Array.isArray(segments)) return false;
      return writeAgentControlPatch({
        agentDecisionPromptSegments: normalizePromptSegmentList(segments, createDefaultDecisionSegments()),
      });
    },

    async resetAgentDecisionPromptSegments(): Promise<boolean> {
      return writeAgentControlPatch({
        agentDecisionPromptSegments: createDefaultDecisionSegments(),
      });
    },

    async getAgentSkillifyPromptSegments(): Promise<AgentPromptSegmentDto[]> {
      return readResolvedAgentConfig().agentSkillifyPromptSegments;
    },

    async setAgentSkillifyPromptSegments(segments: unknown): Promise<boolean> {
      if (!Array.isArray(segments)) return false;
      return writeAgentControlPatch({
        agentSkillifyPromptSegments: normalizePromptSegmentList(segments, createDefaultSkillifySegments()),
      });
    },

    async resetAgentSkillifyPromptSegments(): Promise<boolean> {
      return writeAgentControlPatch({
        agentSkillifyPromptSegments: createDefaultSkillifySegments(),
      });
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
      const conflictPolicy = normalizeConflictPolicy(opts['conflictPolicy']);
      const destructiveChangeConfirmed = opts['destructiveChangeConfirmed'] === true;

      // PR-32 (master `parseImportedTemplateData_ACU`): strict structural
      // validation with clear Chinese errors before anything is written.
      let parsedRaw: unknown;
      if (typeof templateData === 'string') {
        const trimmed = templateData.trim();
        if (!trimmed) {
          return { success: false, scope, message: '模板导入失败：模板数据为空。', error: '模板数据为空。' };
        }
        try {
          parsedRaw = JSON.parse(trimmed) as unknown;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return { success: false, scope, message: `导入失败: JSON解析错误: ${msg}`, error: msg };
        }
      } else if (isPlainRecord(templateData)) {
        parsedRaw = templateData;
      } else {
        return {
          success: false,
          scope,
          message: '模板导入失败：无效的模板数据：必须是 JSON 对象或 JSON 字符串',
          error: '无效的模板数据：必须是 JSON 对象或 JSON 字符串',
        };
      }
      if (!isPlainRecord(parsedRaw)) {
        return {
          success: false,
          scope,
          message: '模板导入失败：模板数据必须是 JSON 对象。',
          error: '模板数据必须是 JSON 对象。',
        };
      }
      const validationError = validateTemplateCatalogObject(parsedRaw);
      if (validationError) {
        return {
          success: false,
          scope,
          message: `模板导入失败：${validationError}`,
          error: validationError,
        };
      }

      const rawClone = JSON.parse(JSON.stringify(parsedRaw)) as Record<string, unknown>;
      const deduplication = deduplicateSeedRows(rawClone);
      const templateJson = JSON.stringify(rawClone);
      const normalized = normalizeTemplatePreset(
        { name: presetName, templateJson, updatedAt: Date.now() },
        presetName,
      );
      if (!normalized) {
        return { success: false, scope, message: '模板导入失败：无法规范化模板预设。', error: '无法规范化模板预设。' };
      }

      const templateCatalog = createMinimalCatalogFromRaw(rawClone);
      const currentCatalog = services.table.getCatalog();
      const runtimeHasData = catalogHasDataRows(currentCatalog);
      const templateHasData = catalogHasDataRows(templateCatalog);
      // Master derivation (`resolveDefaultTemplateDataMode_ACU`): an
      // explicit dataMode wins; otherwise a data-carrying template replaces
      // only into an empty runtime and seeds into a populated one.
      const dataMode: TemplateImportDataMode = normalizeImportDataMode(opts['dataMode'])
        ?? (templateHasData ? (runtimeHasData ? 'seed' : 'replace') : 'seed');

      if (scope === 'chat') {
        const chat = services.host.getChat();
        const chatId = services.host.getChatId()?.trim() ?? '';
        if (!Array.isArray(chat) || chat.length === 0 || !chatId) {
          return {
            success: false,
            scope,
            message: '模板导入失败：当前没有可绑定的目标聊天，已取消模板提交。',
            error: 'empty_chat',
            dataMode,
            conflictPolicy,
            deduplication,
          };
        }

        // Destructive blockers are checked BEFORE any preset/override write
        // (master reconciliation returns `saved:false` with blockers).
        const blockers = computeTemplateBlockers(templateCatalog);
        if (blockers.length > 0 && !destructiveChangeConfirmed) {
          const joined = blockers.join('；');
          return {
            success: false,
            scope,
            message: `模板导入失败：模板变更会删除现有表或列：${joined}`,
            error: joined,
            blockers,
            dataMode,
            conflictPolicy,
            deduplication,
          };
        }

        let applyCatalog: TableCatalog = templateCatalog;
        let preserveExistingRows = true;
        let conflicts: TemplateMergeConflict[] = [];
        if (dataMode === 'seed') {
          applyCatalog = toSeedCatalog(templateCatalog);
          preserveExistingRows = true;
        } else if (dataMode === 'replace') {
          applyCatalog = templateCatalog;
          preserveExistingRows = false;
        } else {
          const merged = buildMergedTemplateCatalog(templateCatalog, currentCatalog, conflictPolicy);
          conflicts = merged.conflicts;
          if (conflictPolicy === 'reject' && conflicts.length > 0) {
            const messages = conflicts.map(
              conflict => `合并冲突：${conflict.sheetName} (${conflict.sheetKey}) 行 ${conflict.rowId} 与当前数据冲突，策略 reject 已拒绝导入。`,
            );
            const joined = messages.join('；');
            return {
              success: false,
              scope,
              message: `模板导入失败：${joined}`,
              error: joined,
              blockers: messages,
              conflicts,
              dataMode,
              conflictPolicy,
              deduplication,
            };
          }
          applyCatalog = merged.catalog;
          preserveExistingRows = false;
        }

        const presetWrite = await services.settings.upsertTemplatePreset(normalized);
        if (!presetWrite.ok) {
          return {
            success: false,
            scope,
            message: `模板导入失败：模板已解析，但保存模板预设失败：${presetWrite.error ?? 'settings write failed'}`,
            error: presetWrite.error ?? 'save_failed',
            dataMode,
            conflictPolicy,
            deduplication,
            conflicts,
          };
        }
        const isolationCode = services.settings.getActiveIsolationCode();
        const overrideWrite = await services.settings.withWrite(draft => {
          const profile = draft.profiles[isolationCode];
          if (!profile) return;
          const current = profile.sections[CHAT_TEMPLATE_OVERRIDES_SECTION];
          const map = isPlainRecord(current) ? { ...current } : {};
          map[chatId] = normalized.name;
          profile.sections[CHAT_TEMPLATE_OVERRIDES_SECTION] = map;
        });
        if (!overrideWrite.ok) {
          return {
            success: false,
            scope,
            message: `模板导入失败：绑定聊天模板预设失败：${overrideWrite.error ?? 'write_failed'}`,
            error: overrideWrite.error ?? 'write_failed',
            dataMode,
            conflictPolicy,
            deduplication,
            conflicts,
          };
        }
        const applied = await applyTemplateCatalogToTable(services, applyCatalog, preserveExistingRows);
        return {
          success: true,
          scope,
          presetName: normalized.name,
          message: `模板已成功导入到当前聊天（预设名：${normalized.name}）`,
          runtimeReady: services.table.isSqlReadReady(),
          dataMode,
          conflictPolicy,
          deduplication,
          conflicts,
          ...(applied ? {} : { warning: '模板已保存到当前聊天，但运行时尚未应用（运行时未就绪）。' }),
        };
      }

      const writeRes = await services.settings.upsertTemplatePreset(normalized);
      if (!writeRes.ok) {
        return {
          success: false,
          scope,
          message: `模板导入失败：模板已解析，但保存全局模板预设失败：${writeRes.error ?? 'settings write failed'}`,
          error: writeRes.error ?? 'save_failed',
          dataMode,
          conflictPolicy,
          deduplication,
        };
      }

      return {
        success: true,
        scope,
        presetName: normalized.name,
        message: `模板已保存为全局预设：${normalized.name}。你可以在"全局模板预设"下拉中手动切换到它。`,
        dataMode,
        conflictPolicy,
        deduplication,
      };
    },

    getTableTemplate(options?: unknown): Record<string, unknown> | null {
      const opts = isPlainRecord(options) ? options : {};
      const scope: 'global' | 'chat' =
        typeof opts['scope'] === 'string' && opts['scope'].trim().toLowerCase() === 'global'
          ? 'global'
          : 'chat';
      const presetName = typeof opts['presetName'] === 'string' ? opts['presetName'].trim() : '';
      const snapshot = services.settings.getSnapshot();

      let jsonText = '';
      if (presetName && Object.prototype.hasOwnProperty.call(snapshot.templatePresets, presetName)) {
        jsonText = snapshot.templatePresets[presetName]?.templateJson ?? '';
      }
      if (!jsonText && scope === 'chat') {
        const chatId = services.host.getChatId()?.trim() ?? '';
        const overrides = services.settings.getActiveProfile().sections[CHAT_TEMPLATE_OVERRIDES_SECTION];
        if (chatId && isPlainRecord(overrides)) {
          const overrideName = overrides[chatId];
          if (
            typeof overrideName === 'string'
            && overrideName.trim()
            && Object.prototype.hasOwnProperty.call(snapshot.templatePresets, overrideName)
          ) {
            jsonText = snapshot.templatePresets[overrideName]?.templateJson ?? '';
          }
        }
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
