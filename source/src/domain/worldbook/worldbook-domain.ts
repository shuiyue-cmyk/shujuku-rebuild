/**
 * domain/worldbook/worldbook-domain.ts — Composite IWorldbookDomain service
 * coordinating read-scope resolution, table->worldbook injection, and
 * agent takeover/skill orchestration.
 *
 * Zero global mutable state, zero legacy imports.
 */

import type { Clock, IHostGateway, Logger, WorldbookEntryRecord } from '../../core/contracts';
import type { TableCatalog } from '../../core/table-model';
import type { IAiGateway, ISettingsDomain } from '../contracts';
import type {
  AgentDecisionRequest,
  AgentDecisionResult,
  AgentSkillMeta,
  AgentTakeoverResult,
  AgentWorldbookControlMode,
  CollectedWorldbookEntry,
  IWorldbookDomain,
  WorldbookReadConfig,
  WorldbookSyncResult,
} from '../m4-contracts';
import type { ISqliteEngine } from '../../core/contracts';
import type { NameMapper } from '../../core/template-vars';
import {
  AgentWorldbookEngine,
  type AgentWorldbookRollbackPatch,
  type AgentWorldbookSkippedEntryReason,
  type LegacyHiddenAgentMigrationResult,
  type SkillifyEntriesOptions,
  type SkillifyEntriesResult,
  type TemporaryGreenlightSnapshot,
} from './agent-skill-engine';
import { isOutlineTableEntry, isSummaryIndexEntry } from './comment-meta';
import { WorldbookInjectionEngine } from './injection-engine';
import { collectWorldbookEntries, resolveTargetWorldbooks } from './read-scope';
import { FLIGHT_MODE_META_FIELD, normalizeFlightModeState } from '../table/flight-mode';

export const AGENT_WORLDBOOK_CONTROL_SECTION_KEY = 'agentWorldbookControl';

export type ExtendedAgentWorldbookControlMode = AgentWorldbookControlMode | 'passive';

/** Minimal flight-mode read surface (e.g. TableDomainService) for auto-filtering worldbook export. */
export interface WorldbookFlightModeProvider {
  readonly getFlightModeState?: () => {
    readonly enabled: boolean;
    readonly hiddenRowIds: readonly string[];
  };
  readonly getHiddenChronicleRowIds?: () =>
    | readonly string[]
    | Promise<readonly string[]>;
}

export interface WorldbookDomainDeps {
  readonly host: IHostGateway;
  readonly settings?: ISettingsDomain;
  readonly aiGateway?: IAiGateway;
  readonly clock?: Clock;
  readonly logger?: Logger;
  /** Optional flight-mode provider; when absent, chat-meta flight state is read directly. */
  readonly flightModeProvider?: WorldbookFlightModeProvider;
  readonly getFlightModeHiddenRowIds?: (
    isolationKey?: string,
  ) => readonly string[] | Promise<readonly string[]>;
  /** Optional template-vars runtime forwarded to the Agent engine (P0-A9). */
  readonly getTemplateCatalog?: () => import('../../core/table-model').TableCatalog | null | undefined;
  readonly sqliteEngine?: ISqliteEngine;
  readonly nameMapper?: NameMapper;
  readonly rng?: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type TakeoverResultWithSkippedReasons = AgentTakeoverResult & {
  readonly skippedReasons?: readonly AgentWorldbookSkippedEntryReason[];
};

function mergeTakeoverResults(
  results: readonly TakeoverResultWithSkippedReasons[],
): TakeoverResultWithSkippedReasons {
  const skippedReasons = results.flatMap(result => [...(result.skippedReasons ?? [])]);
  return {
    ok: results.every(result => result.ok),
    updated: results.reduce((sum, result) => sum + result.updated, 0),
    skipped: results.reduce((sum, result) => sum + result.skipped, 0),
    failed: results.reduce((sum, result) => sum + result.failed, 0),
    errors: results.flatMap(result => [...result.errors]),
    ...(skippedReasons.length > 0 ? { skippedReasons } : {}),
  };
}

function readControlModeFromSettings(settings?: ISettingsDomain): ExtendedAgentWorldbookControlMode {
  if (!settings) return 'disabled';
  const section = settings.getActiveProfile().sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY];
  if (section === 'agent' || section === 'passive' || section === 'disabled') {
    return section;
  }
  if (section && typeof section === 'object' && !Array.isArray(section)) {
    const mode = (section as Record<string, unknown>).mode;
    if (mode === 'agent' || mode === 'passive' || mode === 'disabled') {
      return mode;
    }
  }
  return 'disabled';
}

export class WorldbookDomainService implements IWorldbookDomain {
  private readonly host: IHostGateway;
  private readonly settings: ISettingsDomain | undefined;
  private readonly flightModeProvider: WorldbookFlightModeProvider | undefined;
  private readonly flightModeHiddenRowIdsProvider:
    | ((isolationKey?: string) => readonly string[] | Promise<readonly string[]>)
    | undefined;
  readonly injectionEngine: WorldbookInjectionEngine;
  readonly agentEngine: AgentWorldbookEngine;
  private controlMode: ExtendedAgentWorldbookControlMode;
  private unsubscribeSettings: (() => void) | null = null;

  constructor(deps: WorldbookDomainDeps) {
    this.host = deps.host;
    this.settings = deps.settings;
    this.flightModeProvider = deps.flightModeProvider;
    this.flightModeHiddenRowIdsProvider = deps.getFlightModeHiddenRowIds;
    this.injectionEngine = new WorldbookInjectionEngine({
      host: deps.host,
      logger: deps.logger,
    });
    this.agentEngine = new AgentWorldbookEngine({
      host: deps.host,
      settings: deps.settings,
      aiGateway: deps.aiGateway,
      clock: deps.clock,
      logger: deps.logger,
      getTemplateCatalog: deps.getTemplateCatalog,
      sqliteEngine: deps.sqliteEngine,
      nameMapper: deps.nameMapper,
      rng: deps.rng,
    });
    this.controlMode = readControlModeFromSettings(deps.settings);

    if (deps.settings) {
      this.unsubscribeSettings = deps.settings.subscribe(() => {
        this.controlMode = readControlModeFromSettings(this.settings);
      });
    }
  }

  resolveTargetBooks(config: WorldbookReadConfig): Promise<string[]> {
    return resolveTargetWorldbooks(this.host, config);
  }

  collectWorldbookContext(
    config: WorldbookReadConfig,
    matchText?: string,
  ): Promise<{ entries: readonly CollectedWorldbookEntry[]; formattedText: string }> {
    // PW-38: while Agent takeover is active, host entries are disabled (or
    // greenlit constant) — but non-Agent readers (table fill / plot /
    // recall) must read them through the pre-takeover snapshot view, or
    // managed entries silently vanish from every regular prompt. The
    // engine's `applyPreTakeoverSnapshotView` is the identity for entries
    // that are not effectively taken over, so wrapping the host here is
    // behaviour-preserving when no takeover is active. Host entries
    // themselves are never mutated by a read.
    const engine = this.agentEngine;
    const host = this.host;
    const virtualHost = new Proxy(host, {
      get(target, prop) {
        if (prop === 'getWorldbookEntries') {
          return async (bookName: string): Promise<WorldbookEntryRecord[]> => {
            const entries = await target.getWorldbookEntries(bookName);
            return entries.map(entry => engine.applyPreTakeoverSnapshotView(bookName, entry));
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as IHostGateway;
    return collectWorldbookEntries(virtualHost, config, matchText);
  }

  private readOutlineEntryEnabled(): boolean {
    // Legacy default (`d681465c` defaultWorldbookConfig): outline entry
    // disabled with 0-TK occupy mode on. An explicit boolean field wins;
    // otherwise the zero-TK flag decides; otherwise disabled.
    if (!this.settings) return false;
    const sections = this.settings.getActiveProfile().sections;
    const wbCfg = sections['worldbookConfig'];
    if (wbCfg && typeof wbCfg === 'object' && !Array.isArray(wbCfg)) {
      const rec = wbCfg as Record<string, unknown>;
      if (typeof rec['outlineEntryEnabled'] === 'boolean') {
        return rec['outlineEntryEnabled'];
      }
      if (typeof rec['zeroTkOccupyMode'] === 'boolean') {
        return !rec['zeroTkOccupyMode'];
      }
    }
    if (typeof sections['outlineEntryEnabled'] === 'boolean') {
      return sections['outlineEntryEnabled'];
    }
    if (typeof sections['zeroTkOccupyMode'] === 'boolean') {
      return !sections['zeroTkOccupyMode'];
    }
    return false;
  }

  /**
   * Configured injection target from profile settings:
   * `worldbookConfig.injectionTarget`, then legacy `targetBook`, then a
   * top-level `injectionTarget` section, defaulting to `'character'`.
   */
  private readConfiguredInjectionTarget(): string {
    if (!this.settings) return 'character';
    const sections = this.settings.getActiveProfile().sections;
    const wbCfg = sections['worldbookConfig'];
    if (wbCfg && typeof wbCfg === 'object' && !Array.isArray(wbCfg)) {
      const rec = wbCfg as Record<string, unknown>;
      const injectionTarget = typeof rec['injectionTarget'] === 'string' ? rec['injectionTarget'].trim() : '';
      if (injectionTarget) return injectionTarget;
      const targetBook = typeof rec['targetBook'] === 'string' ? rec['targetBook'].trim() : '';
      if (targetBook) return targetBook;
    }
    const topLevel = typeof sections['injectionTarget'] === 'string' ? sections['injectionTarget'].trim() : '';
    return topLevel || 'character';
  }

  async resolveInjectionTarget(rawTarget?: string): Promise<string | null> {
    if (!this.host.isWorldbookAvailable()) return null;

    // An omitted argument means "use the configured injectionTarget";
    // an explicit argument (including `'character'`) always wins.
    const target = rawTarget !== undefined
      ? rawTarget.trim()
      : this.readConfiguredInjectionTarget();
    let candidate: string | null = null;

    if (!target || target === 'character') {
      const binding = await this.host.getCharacterWorldbookBinding();
      candidate = binding.primary && binding.primary.trim() ? binding.primary.trim() : null;
    } else {
      candidate = target;
    }

    if (!candidate) {
      return null;
    }

    // Verify the worldbook actually exists; NEVER fall back to listWorldbooks()[0].
    const resolved = await this.host.resolveRawWorldbookName(candidate);
    return resolved && resolved.trim() ? resolved.trim() : null;
  }

  /**
   * Current flight-mode hidden chronicle row ids for worldbook export.
   * Prefers an injected provider; otherwise reads flight state from the
   * chat-meta anchor (`udb_v3_meta.scopedConfigs[<iso>].flightModeByIsolationKey[<iso>]`,
   * plus the legacy `scopedConfigs['']` nesting). Never reads the
   * cross-chat profile mirror, so one chat's flight mode cannot hide
   * rows in another chat.
   */
  async getFlightModeHiddenRowIds(isolationKey?: string): Promise<readonly string[]> {
    try {
      if (this.flightModeHiddenRowIdsProvider) {
        return [...(await this.flightModeHiddenRowIdsProvider(isolationKey))];
      }
      if (this.flightModeProvider?.getHiddenChronicleRowIds) {
        return [...(await this.flightModeProvider.getHiddenChronicleRowIds())];
      }
      if (this.flightModeProvider?.getFlightModeState) {
        const state = this.flightModeProvider.getFlightModeState();
        return state.enabled ? [...state.hiddenRowIds] : [];
      }
    } catch {
      return [];
    }

    try {
      const chat = this.host.getChat();
      const anchor = chat.length > 0 ? (chat[0] as unknown as Record<string, unknown>) : null;
      const meta = anchor && isPlainRecord(anchor['udb_v3_meta']) ? anchor['udb_v3_meta'] : null;
      const scopedConfigs = meta && isPlainRecord(meta['scopedConfigs']) ? meta['scopedConfigs'] : null;
      if (!scopedConfigs) return [];

      const candidates: string[] = [];
      const pushCandidate = (value: string | undefined): void => {
        const trimmed = (value ?? '').trim();
        if (!candidates.includes(trimmed)) candidates.push(trimmed);
      };
      pushCandidate(isolationKey);
      pushCandidate(this.settings?.getActiveIsolationCode());
      pushCandidate('');

      const readState = (raw: unknown): readonly string[] => {
        const state = normalizeFlightModeState(raw);
        return state.enabled ? state.hiddenRowIds : [];
      };
      for (const code of candidates) {
        const scoped = scopedConfigs[code];
        if (isPlainRecord(scoped) && isPlainRecord(scoped[FLIGHT_MODE_META_FIELD])) {
          const byIso = scoped[FLIGHT_MODE_META_FIELD];
          if (Object.prototype.hasOwnProperty.call(byIso, code)) {
            return readState(byIso[code]);
          }
        }
        const legacyScoped = scopedConfigs[''];
        if (isPlainRecord(legacyScoped) && isPlainRecord(legacyScoped[FLIGHT_MODE_META_FIELD])) {
          const byIso = legacyScoped[FLIGHT_MODE_META_FIELD];
          if (Object.prototype.hasOwnProperty.call(byIso, code)) {
            return readState(byIso[code]);
          }
        }
      }
    } catch {
      return [];
    }
    return [];
  }

  async setOutlineEntryEnabled(enabled: boolean): Promise<boolean> {
    if (this.settings) {
      const iso = this.settings.getActiveIsolationCode();
      await this.settings.withWrite(draft => {
        const profile = draft.profiles[iso];
        if (!profile) return;
        const wbRaw = profile.sections['worldbookConfig'];
        const wbCfg =
          wbRaw && typeof wbRaw === 'object' && !Array.isArray(wbRaw)
            ? { ...(wbRaw as Record<string, unknown>) }
            : {};
        wbCfg['outlineEntryEnabled'] = Boolean(enabled);
        wbCfg['zeroTkOccupyMode'] = !Boolean(enabled);
        profile.sections['worldbookConfig'] = wbCfg;
        profile.sections['outlineEntryEnabled'] = Boolean(enabled);
      });
    }

    const targetBook = await this.resolveInjectionTarget();
    if (!targetBook) return true;

    const entries = await this.host.getWorldbookEntries(targetBook);
    // Match under canonical/legacy isolation naming, and toggle the
    // summary-index entry together with the outline (legacy 0-TK pair).
    const updates = entries
      .filter(entry => isOutlineTableEntry(entry) || isSummaryIndexEntry(entry))
      .map(entry => ({ ...entry, enabled: Boolean(enabled) }));

    if (updates.length === 0) return true;
    return this.host.setWorldbookEntries(targetBook, updates);
  }

  async syncCatalogToWorldbook(
    catalog: TableCatalog,
    targetBook: string,
    options?: {
      isolationKey?: string;
      suppressInGreeting?: boolean;
      outlineEntryEnabled?: boolean;
      hiddenChronicleRowIds?: readonly string[];
      includeCombinedReadableExport?: boolean;
    },
  ): Promise<WorldbookSyncResult> {
    // Flight Mode hidden chronicle rows must never reach worldbook export,
    // regardless of which caller drove the sync.
    const autoHidden = await this.getFlightModeHiddenRowIds(options?.isolationKey);
    const mergedHidden = Array.from(new Set([
      ...(options?.hiddenChronicleRowIds ?? []),
      ...autoHidden,
    ]));
    return this.injectionEngine.syncCatalogToWorldbook(catalog, targetBook, {
      ...options,
      ...(mergedHidden.length > 0 ? { hiddenChronicleRowIds: mergedHidden } : {}),
      outlineEntryEnabled:
        options?.outlineEntryEnabled !== undefined
          ? options.outlineEntryEnabled
          : this.readOutlineEntryEnabled(),
    });
  }

  buildSelectedEntriesPromptBlock(selectedEntries: readonly CollectedWorldbookEntry[]): string {
    return this.agentEngine.buildSelectedEntriesPromptBlock(selectedEntries);
  }

  grantTemporaryGreenlights(
    selectedEntries: readonly CollectedWorldbookEntry[],
  ): Promise<TemporaryGreenlightSnapshot[]> {
    return this.agentEngine.grantTemporaryGreenlights(selectedEntries);
  }

  restoreTemporaryGreenlights(
    snapshots: readonly TemporaryGreenlightSnapshot[],
  ): Promise<number> {
    return this.agentEngine.restoreTemporaryGreenlights(snapshots);
  }

  deleteAllGeneratedEntries(targetBook: string, isolationKey?: string): Promise<number> {
    return this.injectionEngine.deleteAllGeneratedEntries(targetBook, isolationKey);
  }

  getAgentControlMode(): AgentWorldbookControlMode {
    return this.controlMode as AgentWorldbookControlMode;
  }

  getEffectiveAgentControlMode(): ExtendedAgentWorldbookControlMode {
    return this.controlMode;
  }

  async setAgentControlMode(
    mode: ExtendedAgentWorldbookControlMode,
    options?: { bookNames?: readonly string[]; runTakeover?: boolean; restoreOnDisable?: boolean },
  ): Promise<AgentTakeoverResult> {
    this.controlMode = mode;

    if (this.settings) {
      const isolationCode = this.settings.getActiveIsolationCode();
      await this.settings.withWrite(draft => {
        const profile = draft.profiles[isolationCode];
        if (profile) {
          const prev = profile.sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY];
          const prevObj =
            prev && typeof prev === 'object' && !Array.isArray(prev)
              ? (prev as Record<string, unknown>)
              : {};
          profile.sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY] = {
            ...prevObj,
            mode,
            enabled: mode !== 'disabled',
          };
        }
      });
    }

    const resolveActionBooks = async (): Promise<string[]> => {
      if (options?.bookNames && options.bookNames.length > 0) {
        return options.bookNames.slice();
      }
      if (!this.host.isWorldbookAvailable()) return [];
      const binding = await this.host.getCharacterWorldbookBinding();
      const books: string[] = [];
      if (binding.primary && binding.primary.trim()) {
        books.push(binding.primary.trim());
      }
      for (const extra of binding.additional) {
        const trimmed = extra.trim();
        if (trimmed && !books.includes(trimmed)) {
          books.push(trimmed);
        }
      }
      return books;
    };

    if (mode === 'agent' && options?.runTakeover !== false) {
      const books = await resolveActionBooks();
      // Scope/character switches: books that were taken over before (per the
      // persisted snapshot) but are no longer in scope must be restored
      // first, otherwise their entries stay disabled forever.
      const snapshotBooks = this.agentEngine.getSnapshotBookNames();
      const resolvedRequested = new Set<string>();
      for (const bookName of books) {
        const raw = await this.host.resolveRawWorldbookName(bookName);
        resolvedRequested.add((raw ?? bookName).trim());
      }
      const staleBooks = snapshotBooks.filter(book => !resolvedRequested.has(book.trim()));
      const results: AgentTakeoverResult[] = [];
      if (staleBooks.length > 0) {
        results.push(await this.agentEngine.restoreWorldbooks(staleBooks));
      }
      results.push(await this.agentEngine.takeoverWorldbooks(books));
      return mergeTakeoverResults(results);
    }

    if (mode === 'disabled' && options?.restoreOnDisable !== false) {
      const books = await resolveActionBooks();
      // Disabling restores across ALL previously taken-over books (the
      // snapshot union), not just the current scope/binding.
      const snapshotBooks = this.agentEngine.getSnapshotBookNames();
      const union: string[] = [];
      for (const bookName of [...books, ...snapshotBooks]) {
        const trimmed = bookName.trim();
        if (trimmed && !union.includes(trimmed)) union.push(trimmed);
      }
      return this.agentEngine.restoreWorldbooks(union);
    }

    // `passive` (and explicit no-op flags) only persists the mode: it never
    // coerces to `disabled` and never runs takeover/restore.
    return { ok: true, updated: 0, skipped: 0, failed: 0, errors: [] };
  }

  /** Book names with taken-over entries in the persisted snapshot. */
  getSnapshotBookNames(): string[] {
    return this.agentEngine.getSnapshotBookNames();
  }

  /** Crash/refresh recovery for temporary greenlights (call at startup/chat-open). */
  recoverPendingGreenlights(): Promise<number> {
    return this.agentEngine.recoverPendingGreenlights();
  }

  /**
   * PW-35: migrates hidden legacy Agent config/snapshot/greenlight entries
   * (master `d681465c` in-worldbook state entries) into the settings
   * sidecar, once, when the sidecar pieces are empty/missing. After a
   * successful migration the cached control mode is refreshed so the
   * upgraded user's Agent mode takes effect immediately.
   */
  async migrateLegacyHiddenAgentEntriesIfNeeded(
    bookNames?: readonly string[],
  ): Promise<LegacyHiddenAgentMigrationResult> {
    const result = await this.agentEngine.migrateLegacyHiddenAgentEntriesIfNeeded(bookNames);
    if (result.controlMigrated) {
      this.controlMode = readControlModeFromSettings(this.settings);
    }
    return result;
  }

  /**
   * PW-38: restores native pre-takeover state after an Agent decision
   * failure so managed entries are not left permanently disabled.
   */
  restoreNativeStateAfterAgentDecisionFailure(
    bookNames?: readonly string[],
  ): Promise<AgentTakeoverResult> {
    return this.agentEngine.restoreNativeStateAfterAgentDecisionFailure(bookNames);
  }

  /** Alias mirroring the master `recoverAgentWorldbookAfterFailure_ACU` name. */
  recoverAgentWorldbookAfterDecisionFailure(
    bookNames?: readonly string[],
  ): Promise<AgentTakeoverResult> {
    return this.agentEngine.recoverAgentWorldbookAfterDecisionFailure(bookNames);
  }

  saveSkillMeta(bookName: string, uid: number | string, meta: AgentSkillMeta): Promise<boolean> {
    return this.agentEngine.saveSkillMeta(bookName, uid, meta);
  }

  deleteSkillMeta(bookName: string, uid: number | string): Promise<boolean> {
    return this.agentEngine.deleteSkillMeta(bookName, uid);
  }

  clearSkillMetas(bookNames: readonly string[]): Promise<number> {
    return this.agentEngine.clearSkillMetas(bookNames);
  }

  /**
   * Sidecar-stored Skill meta for `(bookName, uid)` from
   * `agentWorldbookSkillMetas` (raw/trimmed book-name matching), or `null`.
   * Legacy embedded comment blocks are not consulted here.
   */
  getStoredSkillMeta(bookName: string, uid: number | string): AgentSkillMeta | null {
    return this.agentEngine.getStoredSkillMeta(bookName, uid);
  }

  /**
   * Resolves an entry's Skill meta: sidecar storage first, then the legacy
   * `parseSkillMeta(entry.comment)` fallback.
   */
  resolveEntrySkillMeta(
    bookName: string,
    entry: Pick<WorldbookEntryRecord, 'comment' | 'uid'>,
  ): AgentSkillMeta | null {
    return this.agentEngine.resolveEntrySkillMeta(bookName, entry);
  }

  /** Rolls a snapshot restore back to its pre-images (see engine docs). */
  rollbackAgentWorldbookSnapshotRestore(
    rollbackPatchesByBook: Readonly<Record<string, ReadonlyArray<AgentWorldbookRollbackPatch>>>,
    restoredPatchesByBook?: Readonly<Record<string, ReadonlyArray<AgentWorldbookRollbackPatch>>>,
  ): Promise<boolean> {
    return this.agentEngine.rollbackAgentWorldbookSnapshotRestore(
      rollbackPatchesByBook,
      restoredPatchesByBook,
    );
  }

  skillifyEntries(
    bookName: string,
    uids?: readonly (number | string)[],
    signal?: AbortSignal,
    options?: SkillifyEntriesOptions,
  ): Promise<SkillifyEntriesResult> {
    return this.agentEngine.skillifyEntries(bookName, uids, signal, options);
  }

  evaluateAgentDecision(request: AgentDecisionRequest): Promise<AgentDecisionResult> {
    return this.agentEngine.evaluateAgentDecision(request);
  }

  dispose(): void {
    if (this.unsubscribeSettings) {
      this.unsubscribeSettings();
      this.unsubscribeSettings = null;
    }
  }
}
