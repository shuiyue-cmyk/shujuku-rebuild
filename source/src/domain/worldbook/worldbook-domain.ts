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
import { AgentWorldbookEngine } from './agent-skill-engine';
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

  syncCatalogToWorldbook(
    catalog: TableCatalog,
    targetBook: string,
    options?: { isolationKey?: string; suppressInGreeting?: boolean },
  ): Promise<WorldbookSyncResult> {
    return this.injectionEngine.syncCatalogToWorldbook(catalog, targetBook, options);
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
          profile.sections[AGENT_WORLDBOOK_CONTROL_SECTION_KEY] = { mode };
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
