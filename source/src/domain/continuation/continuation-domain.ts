/**
 * domain/continuation/continuation-domain.ts — Smart Continuation domain service
 * implementing `IContinuationDomain`.
 *
 * - Reads `continuationSettings` from `ISettingsDomain` (API preset resolution,
 *   custom `outlinePrompt` / `agentPrompts`, `stageSize`, `loopTags`,
 *   `minGenerationTokens`, `autoNextStage`, `maxAutomaticStages`, delays, retries).
 * - Isolates sessions & materials by `chatId` and persists/restores state into
 *   `chat[0].extra.udb_v3_continuation` via `IHostGateway`.
 * - Provides real `repairPendingMaterials(sessionId, moduleKeys, signal?)`.
 *
 * Zero global mutable state, zero `any`, zero `replaceAll`.
 */

import { NOOP_LOGGER, SYSTEM_CLOCK, type Clock, type IHostGateway, type Logger } from '../../core/contracts';
import type { EpochGuard } from '../../core/concurrency';
import type { IAiGateway, ISettingsDomain } from '../contracts';
import {
  RESUMABLE_CONTINUATION_STOP_REASONS,
  type ContinuationMaterial,
  type ContinuationSessionState,
  type ContinuationStageSize,
  type IContinuationDomain,
  type StageOutline,
} from '../m5-contracts';
import {
  ContinuationRunner,
  DEFAULT_MAX_RETRIES_PER_TURN,
  DEFAULT_MAX_TURN_LOGS,
  isResumableSession,
  type ContinuationTurnExecutor,
} from './continuation-runner';
import { ContinuationMaterialStore } from './material-store';
import { OutlineValidationError, planContinuationStageOutline } from './outline-planner';

export const DEFAULT_MAX_CONTINUATION_STAGES = 10;
export const DEFAULT_MAX_CONTINUATION_DURATION_MS = 30 * 60 * 1000;
export const CONTINUATION_CHAT_EXTRA_KEY = 'udb_v3_continuation';
export const CONTINUATION_SETTINGS_SECTION = 'continuationSettings';

export interface ContinuationRuntimeConfig {
  readonly apiPresetMode: 'follow_current' | 'fixed' | 'per_agent';
  readonly fixedApiPresetName: string;
  readonly agentApiPresets: Readonly<Record<string, string>>;
  readonly outlinePrompt: string;
  readonly agentPrompts: Readonly<Record<string, string>>;
  readonly stageSize: ContinuationStageSize;
  readonly loopTags: string;
  readonly minGenerationTokens: number;
  readonly autoNextStage: boolean;
  readonly maxAutomaticStages: number;
  readonly loopDelaySeconds: number;
  readonly retryDelaySeconds: number;
  readonly generationRetryLimit: number;
}

export interface ContinuationDomainOptions {
  readonly aiGateway: IAiGateway;
  readonly settings?: ISettingsDomain;
  readonly host?: IHostGateway;
  readonly epochGuard?: EpochGuard;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly maxRetriesPerTurn?: number;
  readonly maxTurnLogs?: number;
  readonly defaultMaxStages?: number;
  readonly defaultMaxDurationMs?: number;
}

interface PersistedContinuationPayload {
  readonly version: 1;
  readonly sessions: readonly ContinuationSessionState[];
  readonly materials: readonly ContinuationMaterial[];
  readonly savedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readStringMap(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === 'string' && val.trim()) {
      out[key] = val.trim();
    }
  }
  return out;
}

function readNumber(raw: unknown, fallback: number, min = 0): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, num);
}

function readContinuationConfig(settings?: ISettingsDomain): ContinuationRuntimeConfig {
  const raw = settings?.getActiveProfile().sections[CONTINUATION_SETTINGS_SECTION];
  const src = isRecord(raw) ? raw : {};

  const modeRaw = src['apiPresetMode'];
  const apiPresetMode: ContinuationRuntimeConfig['apiPresetMode'] =
    modeRaw === 'fixed' || modeRaw === 'per_agent' ? modeRaw : 'follow_current';

  const sizeRaw = src['stageSize'];
  const stageSize: ContinuationStageSize =
    sizeRaw === 'short' || sizeRaw === 'long' || sizeRaw === 'custom' ? sizeRaw : 'standard';

  return {
    apiPresetMode,
    fixedApiPresetName: typeof src['fixedApiPresetName'] === 'string' ? src['fixedApiPresetName'].trim() : '',
    agentApiPresets: readStringMap(src['agentApiPresets']),
    outlinePrompt: typeof src['outlinePrompt'] === 'string' ? src['outlinePrompt'] : '',
    agentPrompts: readStringMap(src['agentPrompts']),
    stageSize,
    loopTags: typeof src['loopTags'] === 'string' ? src['loopTags'].trim() : '',
    minGenerationTokens: Math.floor(readNumber(src['minGenerationTokens'], 0, 0)),
    autoNextStage: src['autoNextStage'] === true,
    maxAutomaticStages: Math.floor(readNumber(src['maxAutomaticStages'], 3, 0)),
    loopDelaySeconds: readNumber(src['loopDelaySeconds'], 5, 0),
    retryDelaySeconds: readNumber(src['retryDelaySeconds'], 3, 0),
    generationRetryLimit: Math.floor(readNumber(src['generationRetryLimit'], 2, 0)),
  };
}

function cloneOutline(outline: StageOutline): StageOutline {
  return {
    stageIndex: outline.stageIndex,
    title: outline.title,
    goal: outline.goal,
    beats: outline.beats.slice(),
    targetTurns: outline.targetTurns,
    status: outline.status,
  };
}

function cloneSession(session: ContinuationSessionState): ContinuationSessionState {
  const cloned: ContinuationSessionState = {
    sessionId: session.sessionId,
    chatId: session.chatId,
    status: session.status,
    ...(session.stopReason !== undefined ? { stopReason: session.stopReason } : {}),
    currentStageIndex: session.currentStageIndex,
    currentTurnInStage: session.currentTurnInStage,
    totalTurnsCompleted: session.totalTurnsCompleted,
    maxStages: session.maxStages,
    maxDurationMs: session.maxDurationMs,
    startedAt: session.startedAt,
    outlines: session.outlines.map(cloneOutline),
    turnLogs: session.turnLogs.map((entry) => ({
      turnIndex: entry.turnIndex,
      stageIndex: entry.stageIndex,
      instruction: entry.instruction,
      ...(entry.generatedSummary !== undefined ? { generatedSummary: entry.generatedSummary } : {}),
      timestamp: entry.timestamp,
    })),
    ...(session.lastError !== undefined ? { lastError: session.lastError } : {}),
  };
  return cloned;
}

export class ContinuationDomainService implements IContinuationDomain {
  private readonly aiGateway: IAiGateway;
  private readonly settings: ISettingsDomain | undefined;
  private readonly host: IHostGateway | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly defaultMaxStages: number;
  private readonly defaultMaxDurationMs: number;
  private readonly materialStore = new ContinuationMaterialStore();
  private readonly runner: ContinuationRunner;
  private readonly sessions = new Map<string, ContinuationSessionState>();
  private sessionSeq = 0;
  private clearGeneration = 0;

  constructor(options: ContinuationDomainOptions) {
    this.aiGateway = options.aiGateway;
    this.settings = options.settings;
    this.host = options.host;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.defaultMaxStages = Math.max(
      1,
      Math.floor(options.defaultMaxStages ?? DEFAULT_MAX_CONTINUATION_STAGES),
    );
    this.defaultMaxDurationMs = Math.max(
      0,
      Math.floor(options.defaultMaxDurationMs ?? DEFAULT_MAX_CONTINUATION_DURATION_MS),
    );

    this.runner = new ContinuationRunner({
      aiGateway: this.aiGateway,
      materialStore: this.materialStore,
      ...(options.epochGuard !== undefined ? { epochGuard: options.epochGuard } : {}),
      clock: this.clock,
      logger: this.logger,
      maxRetriesPerTurn: options.maxRetriesPerTurn ?? DEFAULT_MAX_RETRIES_PER_TURN,
      maxTurnLogs: options.maxTurnLogs ?? DEFAULT_MAX_TURN_LOGS,
    });
  }

  getRuntimeConfig(): ContinuationRuntimeConfig {
    return readContinuationConfig(this.settings);
  }

  resolveAgentPresetId(agentKey = 'outline'): string | undefined {
    const cfg = this.getRuntimeConfig();
    if (cfg.apiPresetMode === 'per_agent' && cfg.agentApiPresets[agentKey]) {
      return cfg.agentApiPresets[agentKey];
    }
    if (cfg.apiPresetMode === 'fixed' && cfg.fixedApiPresetName) {
      return cfg.fixedApiPresetName;
    }
    const featurePresetId = this.settings?.getActiveProfile().featurePresetIds.continuation?.trim();
    if (featurePresetId) return featurePresetId;
    return undefined;
  }

  private getCurrentChatScope(explicitChatId?: string | null): string | null {
    if (explicitChatId !== undefined) {
      return explicitChatId?.trim() || null;
    }
    return this.host?.getChatId()?.trim() || null;
  }

  getMaterialStore(): ContinuationMaterialStore {
    return this.materialStore;
  }

  getSession(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    return session ? cloneSession(session) : null;
  }

  listSessions(chatId?: string | null): readonly ContinuationSessionState[] {
    const filterChat = chatId === undefined ? undefined : (chatId?.trim() || null);
    const result: ContinuationSessionState[] = [];
    for (const session of this.sessions.values()) {
      if (filterChat !== undefined && session.chatId !== filterChat) continue;
      result.push(cloneSession(session));
    }
    return result;
  }

  createSession(options: {
    chatId?: string | null;
    maxStages?: number;
    maxDurationMs?: number;
    seedOutlines?: readonly StageOutline[];
  }): ContinuationSessionState {
    this.sessionSeq += 1;
    const resolvedChatId = this.getCurrentChatScope(options.chatId);
    const sessionId = `cont_${this.clock.now().toString(36)}_${this.sessionSeq}`;
    const seedOutlines = options.seedOutlines ? options.seedOutlines.map(cloneOutline) : [];
    const cfg = this.getRuntimeConfig();

    const session: ContinuationSessionState = {
      sessionId,
      chatId: resolvedChatId,
      status: seedOutlines.length > 0 ? 'awaiting_outline_review' : 'drafting',
      currentStageIndex: 0,
      currentTurnInStage: 0,
      totalTurnsCompleted: 0,
      maxStages: options.maxStages ?? (cfg.maxAutomaticStages > 0 ? cfg.maxAutomaticStages : this.defaultMaxStages),
      maxDurationMs: options.maxDurationMs ?? this.defaultMaxDurationMs,
      startedAt: null,
      outlines: seedOutlines,
      turnLogs: [],
    };

    this.sessions.set(sessionId, session);
    return cloneSession(session);
  }

  upsertMaterial(material: ContinuationMaterial, chatId?: string | null): void {
    const resolvedChat = chatId !== undefined ? chatId : this.getCurrentChatScope();
    this.materialStore.upsert(material, resolvedChat);
  }

  listMaterials(moduleKey?: string, chatId?: string | null): readonly ContinuationMaterial[] {
    const resolvedChat = chatId !== undefined ? chatId : this.getCurrentChatScope();
    return this.materialStore.list(moduleKey, resolvedChat);
  }

  /**
   * Persists sessions & materials for `chatId` into `chat[0].extra.udb_v3_continuation`
   * so refreshing or switching chats keeps data intact and isolated.
   */
  async persistToHost(chatId?: string | null): Promise<boolean> {
    if (!this.host) return false;
    const chat = this.host.getChat();
    if (!Array.isArray(chat) || chat.length === 0) return false;

    const targetChatId = this.getCurrentChatScope(chatId);
    const scopedSessions = this.listSessions(targetChatId);
    const scopedMaterials = this.materialStore.exportSnapshot(targetChatId);

    const payload: PersistedContinuationPayload = {
      version: 1,
      sessions: scopedSessions,
      materials: scopedMaterials,
      savedAt: this.clock.now(),
    };

    const firstMsg = chat[0]!;
    const existingExtra = isRecord(firstMsg.extra) ? { ...firstMsg.extra } : {};
    existingExtra[CONTINUATION_CHAT_EXTRA_KEY] = payload;
    const updatedMessages = chat.slice();
    updatedMessages[0] = { ...firstMsg, extra: existingExtra };

    const ok = await this.host.setChatMessages(updatedMessages);
    if (ok) {
      await this.host.saveChat();
    }
    return ok;
  }

  /**
   * Loads persisted continuation sessions & materials from `chat[0].extra.udb_v3_continuation`
   * for the active chat, isolating them from other chats.
   */
  loadFromHost(chatId?: string | null): { readonly sessionsLoaded: number; readonly materialsLoaded: number } {
    if (!this.host) {
      return { sessionsLoaded: 0, materialsLoaded: 0 };
    }
    const chat = this.host.getChat();
    if (!Array.isArray(chat) || chat.length === 0) {
      return { sessionsLoaded: 0, materialsLoaded: 0 };
    }
    const extra = chat[0]?.extra;
    const raw = isRecord(extra) ? extra[CONTINUATION_CHAT_EXTRA_KEY] : undefined;
    if (!isRecord(raw) || raw['version'] !== 1) {
      return { sessionsLoaded: 0, materialsLoaded: 0 };
    }

    const targetChatId = this.getCurrentChatScope(chatId);
    let sessionsLoaded = 0;
    if (Array.isArray(raw['sessions'])) {
      for (const item of raw['sessions']) {
        if (!isRecord(item) || typeof item['sessionId'] !== 'string') continue;
        const session = item as unknown as ContinuationSessionState;
        this.sessions.set(session.sessionId, cloneSession({
          ...session,
          chatId: targetChatId,
        }));
        sessionsLoaded += 1;
      }
    }

    let materialsLoaded = 0;
    if (Array.isArray(raw['materials'])) {
      const validMaterials = raw['materials'].filter(
        (m): m is ContinuationMaterial => isRecord(m) && typeof m['id'] === 'string' && typeof m['moduleKey'] === 'string',
      );
      this.materialStore.importSnapshot(targetChatId, validMaterials);
      materialsLoaded = validMaterials.length;
    }

    return { sessionsLoaded, materialsLoaded };
  }

  /**
   * Uses the AI gateway to repair/fill missing continuation material modules for a session.
   */
  async repairPendingMaterials(
    sessionId: string,
    moduleKeys: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ readonly repaired: readonly string[]; readonly failed: readonly string[] }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    const uniqueKeys = Array.from(
      new Set(moduleKeys.map(k => k.trim()).filter(Boolean)),
    );
    const repaired: string[] = [];
    const failed: string[] = [];
    const cfg = this.getRuntimeConfig();
    const presetId = this.resolveAgentPresetId('materials');

    for (const moduleKey of uniqueKeys) {
      if (signal?.aborted) break;
      const existing = this.materialStore.list(moduleKey, session.chatId);
      if (existing.some(m => m.content.trim().length > 0)) {
        continue;
      }

      const customPrompt = cfg.agentPrompts[moduleKey]?.trim();
      const outlineSummary = session.outlines
        .map(o => `阶段${o.stageIndex}: ${o.title} — ${o.goal}`)
        .join('\n');

      try {
        const result = await this.aiGateway.complete({
          namespace: `cont-${sessionId}`,
          role: 'continuation',
          ...(presetId ? { presetId } : {}),
          messages: [
            {
              role: 'system',
              content: customPrompt || `请为智能续写补足资料模块「${moduleKey}」，直接输出清晰可用的设定/素材正文。`,
            },
            {
              role: 'user',
              content: outlineSummary
                ? `当前大纲：\n${outlineSummary}\n\n请补足模块：${moduleKey}`
                : `请补足模块：${moduleKey}`,
            },
          ],
          signal,
        });
        const content = result.content.trim();
        if (!content) {
          failed.push(moduleKey);
          continue;
        }
        this.materialStore.upsert({
          id: `repair_${moduleKey}_${this.clock.now()}`,
          moduleKey,
          title: `${moduleKey}（自动补足）`,
          content,
          updatedAt: this.clock.now(),
        }, session.chatId);
        repaired.push(moduleKey);
      } catch (error) {
        if (signal?.aborted) break;
        this.logger.warn(`[continuation] repairPendingMaterials(${moduleKey}) failed:`, error);
        failed.push(moduleKey);
      }
    }

    return { repaired, failed };
  }

  async planStageOutline(
    sessionId: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<StageOutline> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    const stageIndex = session.outlines.length;
    const materials = this.materialStore.list(undefined, session.chatId);
    const materialsText = materials.length > 0
      ? materials
          .map((m) => (m.title.trim() ? `### ${m.title.trim()}\n${m.content.trim()}` : m.content.trim()))
          .filter((entry) => entry.length > 0)
          .join('\n\n')
      : undefined;

    const cfg = this.getRuntimeConfig();
    const presetId = this.resolveAgentPresetId('outline');

    try {
      const outline = await planContinuationStageOutline({
        sessionId,
        stageIndex,
        prompt,
        ...(materialsText !== undefined ? { materialsText } : {}),
        ...(cfg.outlinePrompt.trim() ? { outlinePrompt: cfg.outlinePrompt } : {}),
        ...(presetId ? { presetId } : {}),
        aiGateway: this.aiGateway,
        ...(signal !== undefined ? { signal } : {}),
      });

      const current = this.sessions.get(sessionId);
      if (current) {
        const nextStatus = current.status === 'running' || current.status === 'stopping_after_inflight'
          ? current.status
          : 'awaiting_outline_review';
        this.sessions.set(sessionId, {
          ...current,
          status: nextStatus,
          outlines: [...current.outlines, cloneOutline(outline)],
        });
      }

      return cloneOutline(outline);
    } catch (error) {
      if (error instanceof OutlineValidationError) {
        const current = this.sessions.get(sessionId);
        if (current) {
          this.sessions.set(sessionId, {
            ...current,
            stopReason: 'outline_validation_failed',
            lastError: error.message,
          });
        }
      }
      throw error;
    }
  }

  updateStageOutline(sessionId: string, outline: StageOutline): ContinuationSessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    const cloned = cloneOutline(outline);
    const existingIndex = session.outlines.findIndex(item => item.stageIndex === cloned.stageIndex);
    let nextOutlines: StageOutline[];

    if (existingIndex >= 0) {
      nextOutlines = session.outlines.map((item, idx) =>
        idx === existingIndex ? cloned : cloneOutline(item),
      );
    } else if (session.currentStageIndex >= 0 && session.currentStageIndex < session.outlines.length) {
      const targetStageIndex = session.outlines[session.currentStageIndex]!.stageIndex;
      nextOutlines = session.outlines.map((item, idx) =>
        idx === session.currentStageIndex
          ? { ...cloned, stageIndex: targetStageIndex }
          : cloneOutline(item),
      );
    } else {
      nextOutlines = [
        ...session.outlines.map(cloneOutline),
        { ...cloned, stageIndex: session.outlines.length },
      ];
    }

    const updated: ContinuationSessionState = {
      ...session,
      outlines: nextOutlines,
    };
    this.sessions.set(sessionId, updated);
    return cloneSession(updated);
  }

  approveOutline(sessionId: string): ContinuationSessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }
    if (session.outlines.length === 0) {
      throw new Error(`Continuation session "${sessionId}" has no outlines to approve`);
    }

    const updated: ContinuationSessionState = {
      sessionId: session.sessionId,
      chatId: session.chatId,
      status: 'paused',
      currentStageIndex: session.currentStageIndex,
      currentTurnInStage: session.currentTurnInStage,
      totalTurnsCompleted: session.totalTurnsCompleted,
      maxStages: session.maxStages,
      maxDurationMs: session.maxDurationMs,
      startedAt: session.startedAt,
      outlines: session.outlines.map(cloneOutline),
      turnLogs: session.turnLogs.slice(),
    };

    this.sessions.set(sessionId, updated);
    return cloneSession(updated);
  }

  async startOrResume(
    sessionId: string,
    turnExecutor: ContinuationTurnExecutor,
    signal?: AbortSignal,
  ): Promise<ContinuationSessionState> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Continuation session "${sessionId}" not found`);
    }

    if (session.status === 'completed' || session.status === 'abandoned') {
      return cloneSession(session);
    }

    if (
      session.stopReason !== undefined &&
      !RESUMABLE_CONTINUATION_STOP_REASONS.has(session.stopReason)
    ) {
      return cloneSession(session);
    }

    if (session.outlines.length === 0) {
      const invalid: ContinuationSessionState = {
        ...session,
        status: 'paused',
        stopReason: 'state_invalid',
        lastError: 'Continuation session has no planned stage outlines',
      };
      this.sessions.set(sessionId, invalid);
      return cloneSession(invalid);
    }

    this.materialStore.setActiveChat(session.chatId);
    const clearGenAtStart = this.clearGeneration;
    const finalState = await this.runner.run({
      session,
      turnExecutor,
      ...(signal !== undefined ? { signal } : {}),
      onStateChange: (next) => {
        if (this.clearGeneration !== clearGenAtStart || !this.sessions.has(sessionId)) {
          return;
        }
        this.sessions.set(sessionId, cloneSession(next));
      },
    });

    if (this.clearGeneration !== clearGenAtStart || !this.sessions.has(sessionId)) {
      return cloneSession(finalState);
    }
    this.sessions.set(sessionId, cloneSession(finalState));
    return cloneSession(finalState);
  }

  pause(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    this.runner.pause(sessionId);

    if (
      session.status === 'completed' ||
      session.status === 'abandoned' ||
      session.status === 'paused' ||
      session.status === 'failed'
    ) {
      return cloneSession(session);
    }

    const updated: ContinuationSessionState = {
      ...session,
      status: 'paused',
      stopReason: 'manual',
    };
    this.sessions.set(sessionId, updated);
    return cloneSession(updated);
  }

  stopAfterInflight(sessionId: string): ContinuationSessionState | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    const signalled = this.runner.stopAfterInflight(sessionId);
    if (signalled) {
      const updated: ContinuationSessionState = {
        ...session,
        status: 'stopping_after_inflight',
      };
      this.sessions.set(sessionId, updated);
      return cloneSession(updated);
    }

    if (session.status === 'running') {
      const updated: ContinuationSessionState = {
        ...session,
        status: 'paused',
        stopReason: 'manual',
      };
      this.sessions.set(sessionId, updated);
      return cloneSession(updated);
    }

    return cloneSession(session);
  }

  canResume(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    return isResumableSession(session);
  }

  clearAll(): void {
    this.clearGeneration += 1;
    this.runner.abortAll();
    this.sessions.clear();
    this.materialStore.clear();
  }

  dispose(): void {
    this.runner.abortAll();
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.status === 'running' || session.status === 'stopping_after_inflight') {
        this.sessions.set(sessionId, {
          ...session,
          status: 'paused',
          stopReason: 'manual',
        });
      }
    }
  }
}
