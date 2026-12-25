/**
 * domain/worldbook/worldbook-domain.ts — Composite IWorldbookDomain service
 * coordinating read-scope resolution, table->worldbook injection, and
 * agent takeover/skill orchestration.
 *
 * Zero global mutable state, zero legacy imports.
 */

import type { Clock, IHostGateway, Logger } from '../../core/contracts';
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
import { AgentWorldbookEngine, type TemporaryGreenlightSnapshot } from './agent-skill-engine';
import { stripIsolationPrefix } from './comment-meta';
import { WorldbookInjectionEngine } from './injection-engine';
import { collectWorldbookEntries, resolveTargetWorldbooks } from './read-scope';

export const AGENT_WORLDBOOK_CONTROL_SECTION_KEY = 'agentWorldbookControl';

export type ExtendedAgentWorldbookControlMode = AgentWorldbookControlMode | 'passive';

export interface WorldbookDomainDeps {
  readonly host: IHostGateway;
  readonly settings?: ISettingsDomain;
  readonly aiGateway?: IAiGateway;
  readonly clock?: Clock;
  readonly logger?: Logger;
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
  readonly injectionEngine: WorldbookInjectionEngine;
  readonly agentEngine: AgentWorldbookEngine;
  private controlMode: ExtendedAgentWorldbookControlMode;
  private unsubscribeSettings: (() => void) | null = null;

  constructor(deps: WorldbookDomainDeps) {
    this.host = deps.host;
    this.settings = deps.settings;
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
    return collectWorldbookEntries(this.host, config, matchText);
  }

  private readOutlineEntryEnabled(): boolean {
    if (!this.settings) return true;
    const sections = this.settings.getActiveProfile().sections;
    const wbCfg = sections['worldbookConfig'];
    if (wbCfg && typeof wbCfg === 'object' && !Array.isArray(wbCfg)) {
      const rec = wbCfg as Record<string, unknown>;
      if (typeof rec['outlineEntryEnabled'] === 'boolean') {
        return rec['outlineEntryEnabled'];
      }
      if (rec['zeroTkOccupyMode'] === true) {
        return false;
      }
    }
    if (typeof sections['outlineEntryEnabled'] === 'boolean') {
      return sections['outlineEntryEnabled'];
    }
    return true;
  }

  async resolveInjectionTarget(rawTarget?: string): Promise<string | null> {
    if (!this.host.isWorldbookAvailable()) return null;

    const target = typeof rawTarget === 'string' ? rawTarget.trim() : '';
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
        profile.sections['worldbookConfig'] = wbCfg;
        profile.sections['outlineEntryEnabled'] = Boolean(enabled);
      });
    }

    const targetBook = await this.resolveInjectionTarget();
    if (!targetBook) return true;

    const entries = await this.host.getWorldbookEntries(targetBook);
    const updates = entries
      .filter(entry => {
        const { baseComment } = stripIsolationPrefix(entry.comment);
        return (
          entry.comment === 'TavernDB-ACU-OutlineTable' ||
          baseComment === 'TavernDB-ACU-OutlineTable'
        );
      })
      .map(entry => ({ ...entry, enabled: Boolean(enabled) }));

    if (updates.length === 0) return true;
    return this.host.setWorldbookEntries(targetBook, updates);
  }

  syncCatalogToWorldbook(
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
    return this.injectionEngine.syncCatalogToWorldbook(catalog, targetBook, {
      ...options,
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
      return this.agentEngine.takeoverWorldbooks(books);
    }

    if (mode === 'disabled' && options?.restoreOnDisable !== false) {
      const books = await resolveActionBooks();
      return this.agentEngine.restoreWorldbooks(books);
    }

    return { ok: true, updated: 0, skipped: 0, failed: 0, errors: [] };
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

  skillifyEntries(
    bookName: string,
    uids?: readonly (number | string)[],
    signal?: AbortSignal,
  ): Promise<{ updated: number; failed: number; errors: readonly string[] }> {
    return this.agentEngine.skillifyEntries(bookName, uids, signal);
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
