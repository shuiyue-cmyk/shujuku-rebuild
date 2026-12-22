/**
 * Continuation session lifecycle: drafts, stages/revisions, pending host-turn
 * handles, pending fix cards (apply / dismiss / retry) and session snapshots
 * for persistence and restore.
 */

import type {
  AgentPendingFix,
  ContinuationError,
  ContinuationMaterialModuleId,
  ContinuationPendingHostTurn,
  ContinuationPreparedTurn,
  ContinuationRevisionReason,
  ContinuationSessionState,
  ContinuationSettings,
  ContinuationStage,
  ContinuationStageStatus,
  ContinuationStopReason,
  ContinuationTaskStatus,
  ContinuationWritableModuleId,
  PendingFixCard,
  StageOutline,
} from '../../core/types/continuation';
import { deepClone, isPlainObject } from '../../core/utils/json';
import {
  getContinuationModuleLabel,
  isContinuationWritableModule,
} from './materials-service';

// ─── Final review result contract ───────────────────────────────────────────

export interface ContinuationFinalReviewIssue {
  severity: 'info' | 'warning' | 'error';
  message: string;
  module?: ContinuationMaterialModuleId | string;
  path?: string;
}

export interface ContinuationFinalReviewResult {
  ran: boolean;
  skippedReason?: 'disabled' | 'budget' | 'aborted';
  approved: boolean;
  summary: string;
  issues: ContinuationFinalReviewIssue[];
  rawText?: string;
}

// ─── Draft & pending fix card contracts ─────────────────────────────────────

export interface ContinuationSessionDraft {
  taskId: string | null;
  stageNumber: number;
  originInstruction: string;
  outline: StageOutline | null;
  text: string;
  planningCompleted: boolean;
  draftingCompleted: boolean;
  finalReviewCompleted: boolean;
  createdAt: number;
  updatedAt: number;
}

export type ContinuationSessionDraftPatch = Partial<
  Omit<ContinuationSessionDraft, 'createdAt' | 'updatedAt'>
>;

export type ContinuationPendingFixState = 'pending' | 'applied' | 'dismissed';

export interface ContinuationPendingFixEntry {
  id: string;
  module: ContinuationWritableModuleId;
  card: PendingFixCard;
  fix: AgentPendingFix;
  state: ContinuationPendingFixState;
  updatedAt: number;
}

/** Mirrors legacy `buildContinuationPendingFixCards_ACU` formatting. */
export function buildPendingFixCard(fix: AgentPendingFix): PendingFixCard {
  return {
    module: fix.module,
    title: getContinuationModuleLabel(fix.module) || fix.module,
    attempts: fix.attempts,
    detail: fix.violations.map(violation => violation.message).filter(Boolean).join('；') || fix.lastError,
    meta: `${fix.agentName || '未记录角色'} · 第 ${fix.attempts} 次 · 自楼层 ${fix.firstFailedAtIndex} · ${fix.lastError}`,
  };
}

export function buildPendingFixCards(fixes: readonly AgentPendingFix[] | null | undefined): PendingFixCard[] {
  return (fixes ?? []).map(buildPendingFixCard);
}

function fixEntryBaseId(fix: AgentPendingFix): string {
  return `${fix.module}:${fix.rangeStartIndex}-${fix.rangeEndIndex}`;
}

function normalizeRegisteredFix(fix: AgentPendingFix): AgentPendingFix {
  const clone = deepClone(fix);
  clone.attempts = Math.max(1, Math.floor(Number(clone.attempts) || 1));
  return clone;
}

function buildFixEntries(fixes: readonly AgentPendingFix[], timestamp: number): ContinuationPendingFixEntry[] {
  const entries: ContinuationPendingFixEntry[] = [];
  for (const raw of fixes) {
    if (!raw || !isContinuationWritableModule(raw.module)) continue;
    const fix = normalizeRegisteredFix(raw);
    let id = fixEntryBaseId(fix);
    let suffix = 2;
    while (entries.some(entry => entry.id === id)) {
      id = `${fixEntryBaseId(fix)}#${suffix}`;
      suffix += 1;
    }
    entries.push({
      id,
      module: fix.module,
      card: buildPendingFixCard(fix),
      fix,
      state: 'pending',
      updatedAt: timestamp,
    });
  }
  return entries;
}

// ─── Snapshot & storage contracts ───────────────────────────────────────────

export const CONTINUATION_SESSION_SNAPSHOT_VERSION = 1 as const;

export interface ContinuationSessionSnapshot {
  version: typeof CONTINUATION_SESSION_SNAPSHOT_VERSION;
  enabled: boolean;
  chatIdentity: string;
  taskId: string | null;
  status: ContinuationTaskStatus | null;
  originInstruction: string;
  settings: ContinuationSettings | null;
  stopReason: ContinuationStopReason | null;
  lastError: ContinuationError | null;
  deadlineAt: number | null;
  updatedAt: number | null;
  activeStageId: string | null;
  draft: ContinuationSessionDraft | null;
  stages: ContinuationStage[];
  preparedTurn: ContinuationPreparedTurn | null;
  pendingHostTurn: ContinuationPendingHostTurn | null;
  finalReview: ContinuationFinalReviewResult | null;
  pendingFixes: AgentPendingFix[];
  runStageCount: number;
  stageBudgetBaseCount?: number;
}

export interface ContinuationSessionStoragePort {
  save(snapshot: ContinuationSessionSnapshot): void | Promise<void>;
  load(chatIdentity: string): ContinuationSessionSnapshot | null | undefined | Promise<ContinuationSessionSnapshot | null | undefined>;
}

export interface ContinuationSessionServiceOptions {
  chatIdentity?: string;
  now?: () => number;
  idFactory?: (prefix: string) => string;
  storage?: ContinuationSessionStoragePort;
}

export interface ContinuationStageOutlinePatchOptions {
  reason?: ContinuationRevisionReason;
  replanInstruction?: string;
  status?: ContinuationStageStatus;
  resetProgress?: boolean;
}

export interface CreateContinuationStageInput {
  stageId?: string;
  stageNumber?: number;
  outline: StageOutline;
  status?: ContinuationStageStatus;
  reason?: ContinuationRevisionReason;
  replanInstruction?: string;
  frozen?: boolean;
}

function createDefaultIdFactory(): (prefix: string) => string {
  let sequence = 0;
  return (prefix: string) => {
    sequence += 1;
    return `${prefix}-${Date.now().toString(36)}-${sequence.toString(36)}`;
  };
}

function resolveStageRevisionOutline(stage: ContinuationStage | null | undefined): StageOutline | null {
  if (!stage) return null;
  const revision =
    stage.revisions.find(item => item.revision === stage.activeRevision) ??
    stage.revisions[stage.revisions.length - 1];
  return revision ? revision.outline : null;
}

export function getStageActiveOutline(stage: ContinuationStage | null | undefined): StageOutline | null {
  const outline = resolveStageRevisionOutline(stage);
  return outline ? deepClone(outline) : null;
}

export class ContinuationSessionService {
  private readonly now: () => number;
  private readonly idFactory: (prefix: string) => string;
  private readonly storage?: ContinuationSessionStoragePort;

  private enabled = false;
  private chatIdentity: string;
  private taskId: string | null = null;
  private status: ContinuationTaskStatus | null = null;
  private originInstruction = '';
  private settings: ContinuationSettings | null = null;
  private stopReason: ContinuationStopReason | null = null;
  private lastError: ContinuationError | null = null;
  private deadlineAt: number | null = null;
  private updatedAt: number | null = null;
  private activeStageId: string | null = null;
  private draft: ContinuationSessionDraft | null = null;
  private stages: ContinuationStage[] = [];
  private preparedTurn: ContinuationPreparedTurn | null = null;
  private pendingHostTurn: ContinuationPendingHostTurn | null = null;
  private finalReview: ContinuationFinalReviewResult | null = null;
  private fixEntries: ContinuationPendingFixEntry[] = [];
  private runStageCount = 0;
  private stageBudgetBaseCount: number | undefined;

  constructor(options: ContinuationSessionServiceOptions = {}) {
    this.chatIdentity = options.chatIdentity ?? '';
    this.now = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? createDefaultIdFactory();
    this.storage = options.storage;
  }

  // ─── Identity / settings ──────────────────────────────────────────────────

  getChatIdentity(): string {
    return this.chatIdentity;
  }

  setChatIdentity(chatIdentity: string): void {
    const next = String(chatIdentity ?? '');
    if (next === this.chatIdentity) return;
    this.switchChat(next);
  }

  /** Switching chats discards the current session so state never leaks across chats. */
  switchChat(chatIdentity: string): void {
    this.chatIdentity = String(chatIdentity ?? '');
    this.reset();
  }

  getSettings(): ContinuationSettings | null {
    return this.settings ? deepClone(this.settings) : null;
  }

  setSettings(settings: ContinuationSettings | null): void {
    this.settings = settings ? deepClone(settings) : null;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getTaskId(): string | null {
    return this.taskId;
  }

  getStatus(): ContinuationTaskStatus | null {
    return this.status;
  }

  getOriginInstruction(): string {
    return this.originInstruction;
  }

  // ─── Lifecycle ────────────────────────────────────────────────────────────

  private clearTaskState(): void {
    this.taskId = null;
    this.status = null;
    this.originInstruction = '';
    this.stopReason = null;
    this.lastError = null;
    this.deadlineAt = null;
    this.updatedAt = null;
    this.activeStageId = null;
    this.draft = null;
    this.stages = [];
    this.preparedTurn = null;
    this.pendingHostTurn = null;
    this.finalReview = null;
    this.fixEntries = [];
    this.runStageCount = 0;
    this.stageBudgetBaseCount = undefined;
  }

  reset(): void {
    this.clearTaskState();
    this.enabled = false;
    this.settings = null;
  }

  startTask(input: {
    taskId?: string;
    originInstruction: string;
    settings?: ContinuationSettings | null;
  }): string {
    const origin = String(input.originInstruction ?? '').trim();
    if (!origin) throw new Error('续写任务需要非空的初始要求。');
    this.clearTaskState();
    this.enabled = true;
    this.taskId = input.taskId?.trim() || this.idFactory('task');
    this.originInstruction = origin;
    this.status = 'drafting';
    if (input.settings !== undefined && input.settings !== null) {
      this.settings = deepClone(input.settings);
    }
    const timestamp = this.now();
    this.updatedAt = timestamp;
    this.draft = {
      taskId: this.taskId,
      stageNumber: 1,
      originInstruction: origin,
      outline: null,
      text: '',
      planningCompleted: false,
      draftingCompleted: false,
      finalReviewCompleted: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    return this.taskId;
  }

  setStatus(status: ContinuationTaskStatus): void {
    this.status = status;
    this.updatedAt = this.now();
  }

  markRunning(): void {
    this.status = 'running';
    this.stopReason = null;
    this.updatedAt = this.now();
  }

  markAwaitingOutlineReview(): void {
    this.status = 'awaiting_outline_review';
    this.stopReason = null;
    this.updatedAt = this.now();
  }

  markPaused(input: { stopReason?: ContinuationStopReason | null; error?: ContinuationError | null } = {}): void {
    this.status = 'paused';
    if (Object.prototype.hasOwnProperty.call(input, 'stopReason')) this.stopReason = input.stopReason ?? null;
    if (Object.prototype.hasOwnProperty.call(input, 'error')) {
      this.lastError = input.error ? deepClone(input.error) : null;
    }
    this.updatedAt = this.now();
  }

  markStoppingAfterInflight(): void {
    this.status = 'stopping_after_inflight';
    this.updatedAt = this.now();
  }

  markCompleted(): void {
    this.status = 'completed';
    this.stopReason = 'completed';
    this.lastError = null;
    this.preparedTurn = null;
    this.pendingHostTurn = null;
    this.updatedAt = this.now();
  }

  markAbandoned(): void {
    this.status = 'abandoned';
    this.stopReason = 'manual';
    this.preparedTurn = null;
    this.pendingHostTurn = null;
    this.updatedAt = this.now();
  }

  markFailed(error: ContinuationError | null, stopReason: ContinuationStopReason | null = null): void {
    this.status = 'failed';
    this.lastError = error ? deepClone(error) : null;
    this.stopReason = stopReason;
    this.updatedAt = this.now();
  }

  setDeadline(deadlineAt: number | null): void {
    this.deadlineAt = deadlineAt;
    this.updatedAt = this.now();
  }

  setStageBudgetBaseCount(count: number | undefined): void {
    this.stageBudgetBaseCount = count;
  }

  // ─── Drafts ───────────────────────────────────────────────────────────────

  getDraft(): ContinuationSessionDraft | null {
    return this.draft ? deepClone(this.draft) : null;
  }

  saveDraft(patch: ContinuationSessionDraftPatch): ContinuationSessionDraft {
    const timestamp = this.now();
    if (!this.draft) {
      this.draft = {
        taskId: this.taskId,
        stageNumber: patch.stageNumber ?? this.stages.length + 1,
        originInstruction: this.originInstruction,
        outline: null,
        text: '',
        planningCompleted: false,
        draftingCompleted: false,
        finalReviewCompleted: false,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
    }
    const draft = this.draft;
    for (const key of Object.keys(patch) as Array<keyof ContinuationSessionDraftPatch>) {
      const value = patch[key];
      if (value === undefined) continue;
      if (key === 'outline') {
        draft.outline = value ? deepClone(value as StageOutline) : null;
        continue;
      }
      (draft as unknown as Record<string, unknown>)[key] = value;
    }
    draft.updatedAt = timestamp;
    this.updatedAt = timestamp;
    return deepClone(draft);
  }

  clearDraft(): void {
    this.draft = null;
    this.updatedAt = this.now();
  }

  // ─── Stages ───────────────────────────────────────────────────────────────

  getStages(): ContinuationStage[] {
    return deepClone(this.stages);
  }

  getStage(stageId: string): ContinuationStage | null {
    const stage = this.stages.find(item => item.stageId === stageId);
    return stage ? deepClone(stage) : null;
  }

  getStageByNumber(stageNumber: number): ContinuationStage | null {
    const stage = this.stages.find(item => item.stageNumber === stageNumber);
    return stage ? deepClone(stage) : null;
  }

  getActiveStage(): ContinuationStage | null {
    if (!this.activeStageId) return null;
    return this.getStage(this.activeStageId);
  }

  setActiveStage(stageId: string | null): void {
    this.activeStageId = stageId;
    this.updatedAt = this.now();
  }

  createStage(input: CreateContinuationStageInput): ContinuationStage {
    const timestamp = this.now();
    const stageNumber = input.stageNumber ?? this.stages.length + 1;
    let stageId = input.stageId?.trim() || this.idFactory('stage');
    while (this.stages.some(stage => stage.stageId === stageId)) {
      stageId = this.idFactory('stage');
    }
    const stage: ContinuationStage = {
      stageId,
      stageNumber,
      status: input.status ?? 'awaiting_review',
      activeRevision: 1,
      revisions: [
        {
          revision: 1,
          createdAt: timestamp,
          reason: input.reason ?? 'initial',
          replanInstruction: input.replanInstruction ?? '',
          frozen: input.frozen ?? false,
          outline: deepClone(input.outline),
        },
      ],
      activeNodeIndex: 0,
      activeTurnIndex: 0,
      completedTurns: 0,
    };
    this.stages.push(stage);
    this.activeStageId = stageId;
    this.updatedAt = timestamp;
    return deepClone(stage);
  }

  setStageStatus(
    stageId: string,
    status: ContinuationStageStatus,
    patch: Partial<Pick<ContinuationStage, 'completedTurns' | 'activeNodeIndex' | 'activeTurnIndex' | 'activeRevision'>> = {},
  ): ContinuationStage | null {
    const stage = this.stages.find(item => item.stageId === stageId);
    if (!stage) return null;
    stage.status = status;
    for (const key of Object.keys(patch) as Array<keyof typeof patch>) {
      const value = patch[key];
      if (value === undefined) continue;
      (stage as unknown as Record<string, unknown>)[key] = value;
    }
    this.updatedAt = this.now();
    return deepClone(stage);
  }

  updateStageProgress(
    stageId: string,
    patch: Partial<Pick<ContinuationStage, 'completedTurns' | 'activeNodeIndex' | 'activeTurnIndex'>>,
  ): ContinuationStage | null {
    const stage = this.stages.find(item => item.stageId === stageId);
    if (!stage) return null;
    for (const key of Object.keys(patch) as Array<keyof typeof patch>) {
      const value = patch[key];
      if (value === undefined) continue;
      (stage as unknown as Record<string, unknown>)[key] = value;
    }
    this.updatedAt = this.now();
    return deepClone(stage);
  }

  /** Replaces the active revision's outline (used when accepting a previewed outline). */
  acceptStageOutline(stageId: string, outline?: StageOutline | null): ContinuationStage | null {
    const stage = this.stages.find(item => item.stageId === stageId);
    if (!stage) return null;
    if (outline) {
      const activeRevision =
        stage.revisions.find(item => item.revision === stage.activeRevision) ??
        stage.revisions[stage.revisions.length - 1];
      if (activeRevision) activeRevision.outline = deepClone(outline);
    }
    stage.status = 'running';
    this.updatedAt = this.now();
    return deepClone(stage);
  }

  replaceStageOutline(
    stageId: string,
    outline: StageOutline,
    options: ContinuationStageOutlinePatchOptions = {},
  ): ContinuationStage | null {
    const stage = this.stages.find(item => item.stageId === stageId);
    if (!stage) return null;
    const timestamp = this.now();
    const revision = stage.activeRevision + 1;
    stage.revisions.push({
      revision,
      createdAt: timestamp,
      reason: options.reason ?? 'manual_replan',
      replanInstruction: options.replanInstruction ?? '',
      frozen: false,
      outline: deepClone(outline),
    });
    stage.activeRevision = revision;
    stage.activeNodeIndex = 0;
    stage.activeTurnIndex = 0;
    if (options.resetProgress === true) stage.completedTurns = 0;
    if (options.status) stage.status = options.status;
    this.updatedAt = timestamp;
    return deepClone(stage);
  }

  completeStage(stageId: string): ContinuationStage | null {
    const stage = this.stages.find(item => item.stageId === stageId);
    if (!stage) return null;
    const outline = resolveStageRevisionOutline(stage);
    stage.status = 'completed';
    if (outline) {
      stage.completedTurns = outline.totalTurns;
      if (outline.nodes.length > 0) {
        stage.activeNodeIndex = outline.nodes.length - 1;
        const node = outline.nodes[stage.activeNodeIndex];
        stage.activeTurnIndex = Math.max(0, node.turns.length - 1);
      }
    }
    this.runStageCount += 1;
    this.updatedAt = this.now();
    return deepClone(stage);
  }

  getRunStageCount(): number {
    return this.runStageCount;
  }

  // ─── Host turn handles ────────────────────────────────────────────────────

  getPreparedTurn(): ContinuationPreparedTurn | null {
    return this.preparedTurn ? deepClone(this.preparedTurn) : null;
  }

  setPreparedTurn(prepared: ContinuationPreparedTurn | null): void {
    this.preparedTurn = prepared ? deepClone(prepared) : null;
    this.updatedAt = this.now();
  }

  getPendingHostTurn(): ContinuationPendingHostTurn | null {
    return this.pendingHostTurn ? deepClone(this.pendingHostTurn) : null;
  }

  setPendingHostTurn(pending: ContinuationPendingHostTurn | null): void {
    this.pendingHostTurn = pending ? deepClone(pending) : null;
    this.updatedAt = this.now();
  }

  // ─── Final review ─────────────────────────────────────────────────────────

  getFinalReview(): ContinuationFinalReviewResult | null {
    return this.finalReview ? deepClone(this.finalReview) : null;
  }

  setFinalReview(review: ContinuationFinalReviewResult | null): void {
    this.finalReview = review ? deepClone(review) : null;
    this.updatedAt = this.now();
  }

  // ─── Pending fix cards ────────────────────────────────────────────────────

  setPendingFixes(fixes: readonly AgentPendingFix[]): void {
    const timestamp = this.now();
    this.fixEntries = buildFixEntries(fixes, timestamp);
    this.updatedAt = timestamp;
  }

  /** Upserts fixes; re-registering the same module/range accumulates attempts. */
  registerPendingFixes(fixes: readonly AgentPendingFix[]): ContinuationPendingFixEntry[] {
    const timestamp = this.now();
    const registered: ContinuationPendingFixEntry[] = [];
    for (const raw of fixes) {
      if (!raw || !isContinuationWritableModule(raw.module)) continue;
      const incoming = normalizeRegisteredFix(raw);
      const baseId = fixEntryBaseId(incoming);
      const existing = this.fixEntries.find(entry => entry.id === baseId);
      if (existing) {
        const merged: AgentPendingFix = {
          ...existing.fix,
          ...incoming,
          attempts: existing.fix.attempts + incoming.attempts,
          createdAt: existing.fix.createdAt,
          updatedAt: timestamp,
        };
        existing.fix = merged;
        existing.card = buildPendingFixCard(merged);
        existing.state = 'pending';
        existing.updatedAt = timestamp;
        registered.push(existing);
        continue;
      }
      let id = baseId;
      let suffix = 2;
      while (this.fixEntries.some(entry => entry.id === id)) {
        id = `${baseId}#${suffix}`;
        suffix += 1;
      }
      const entry: ContinuationPendingFixEntry = {
        id,
        module: incoming.module,
        card: buildPendingFixCard(incoming),
        fix: incoming,
        state: 'pending',
        updatedAt: timestamp,
      };
      this.fixEntries.push(entry);
      registered.push(entry);
    }
    this.updatedAt = timestamp;
    return registered.map(entry => deepClone(entry));
  }

  clearPendingFixes(): void {
    this.fixEntries = [];
    this.updatedAt = this.now();
  }

  getPendingFixEntries(): ContinuationPendingFixEntry[] {
    return deepClone(this.fixEntries);
  }

  getPendingFixes(): AgentPendingFix[] {
    return deepClone(
      this.fixEntries.filter(entry => entry.state === 'pending').map(entry => entry.fix),
    );
  }

  getPendingFixCards(): PendingFixCard[] {
    return deepClone(
      this.fixEntries.filter(entry => entry.state === 'pending').map(entry => entry.card),
    );
  }

  private findPendingFixEntry(
    module: ContinuationWritableModuleId,
    rangeStartIndex?: number,
  ): ContinuationPendingFixEntry | undefined {
    return this.fixEntries.find(entry =>
      entry.state === 'pending' &&
      entry.module === module &&
      (rangeStartIndex === undefined || entry.fix.rangeStartIndex === rangeStartIndex),
    );
  }

  applyPendingFixCard(module: ContinuationWritableModuleId, rangeStartIndex?: number): AgentPendingFix | null {
    const entry = this.findPendingFixEntry(module, rangeStartIndex);
    if (!entry) return null;
    entry.state = 'applied';
    entry.updatedAt = this.now();
    this.updatedAt = entry.updatedAt;
    return deepClone(entry.fix);
  }

  dismissPendingFixCard(module: ContinuationWritableModuleId, rangeStartIndex?: number): AgentPendingFix | null {
    const entry = this.findPendingFixEntry(module, rangeStartIndex);
    if (!entry) return null;
    entry.state = 'dismissed';
    entry.updatedAt = this.now();
    this.updatedAt = entry.updatedAt;
    return deepClone(entry.fix);
  }

  retryPendingFixCard(module: ContinuationWritableModuleId, rangeStartIndex?: number): AgentPendingFix | null {
    const entry = this.findPendingFixEntry(module, rangeStartIndex);
    if (!entry) return null;
    const timestamp = this.now();
    entry.fix.attempts += 1;
    entry.fix.updatedAt = timestamp;
    entry.card = buildPendingFixCard(entry.fix);
    entry.updatedAt = timestamp;
    this.updatedAt = timestamp;
    return deepClone(entry.fix);
  }

  // ─── Session state & snapshot ─────────────────────────────────────────────

  captureState(): ContinuationSessionState {
    const activeStage = this.activeStageId
      ? this.stages.find(stage => stage.stageId === this.activeStageId) ?? null
      : null;
    const outline = activeStage
      ? resolveStageRevisionOutline(activeStage)
      : this.draft?.outline ?? null;
    const stageNumber = activeStage?.stageNumber ?? this.draft?.stageNumber ?? null;
    return {
      enabled: this.enabled,
      chatIdentity: this.chatIdentity,
      taskId: this.taskId,
      status: this.status,
      stageNumber,
      completedTurns: activeStage?.completedTurns ?? 0,
      totalTurns: outline?.totalTurns ?? null,
      running: this.status === 'running' || this.status === 'stopping_after_inflight',
      awaitingHost:
        this.preparedTurn !== null ||
        this.pendingHostTurn?.status === 'awaiting_generation',
      stopReason: this.stopReason,
      lastError: this.lastError ? deepClone(this.lastError) : null,
      deadlineAt: this.deadlineAt,
      updatedAt: this.updatedAt,
    };
  }

  exportSnapshot(): ContinuationSessionSnapshot {
    return {
      version: CONTINUATION_SESSION_SNAPSHOT_VERSION,
      enabled: this.enabled,
      chatIdentity: this.chatIdentity,
      taskId: this.taskId,
      status: this.status,
      originInstruction: this.originInstruction,
      settings: this.settings ? deepClone(this.settings) : null,
      stopReason: this.stopReason,
      lastError: this.lastError ? deepClone(this.lastError) : null,
      deadlineAt: this.deadlineAt,
      updatedAt: this.updatedAt,
      activeStageId: this.activeStageId,
      draft: this.draft ? deepClone(this.draft) : null,
      stages: deepClone(this.stages),
      preparedTurn: this.preparedTurn ? deepClone(this.preparedTurn) : null,
      pendingHostTurn: this.pendingHostTurn ? deepClone(this.pendingHostTurn) : null,
      finalReview: this.finalReview ? deepClone(this.finalReview) : null,
      pendingFixes: this.getPendingFixes(),
      runStageCount: this.runStageCount,
      ...(this.stageBudgetBaseCount === undefined ? {} : { stageBudgetBaseCount: this.stageBudgetBaseCount }),
    };
  }

  restoreSnapshot(raw: unknown): ContinuationSessionSnapshot {
    if (!isPlainObject(raw)) throw new Error('续写会话快照格式无效。');
    if (raw.version !== CONTINUATION_SESSION_SNAPSHOT_VERSION) {
      throw new Error(`不支持的续写会话快照版本：${String(raw.version)}`);
    }
    const timestamp = this.now();
    this.enabled = Boolean(raw.enabled);
    this.chatIdentity = typeof raw.chatIdentity === 'string' ? raw.chatIdentity : '';
    this.taskId = typeof raw.taskId === 'string' && raw.taskId ? raw.taskId : null;
    this.status = typeof raw.status === 'string' ? (raw.status as ContinuationTaskStatus) : null;
    this.originInstruction = typeof raw.originInstruction === 'string' ? raw.originInstruction : '';
    this.settings = isPlainObject(raw.settings) ? deepClone(raw.settings as unknown as ContinuationSettings) : null;
    this.stopReason = typeof raw.stopReason === 'string' ? (raw.stopReason as ContinuationStopReason) : null;
    this.lastError = isPlainObject(raw.lastError) ? deepClone(raw.lastError as unknown as ContinuationError) : null;
    this.deadlineAt = typeof raw.deadlineAt === 'number' ? raw.deadlineAt : null;
    this.updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : null;
    this.activeStageId = typeof raw.activeStageId === 'string' && raw.activeStageId ? raw.activeStageId : null;
    this.stages = Array.isArray(raw.stages) ? deepClone(raw.stages as ContinuationStage[]) : [];
    this.draft = null;
    if (isPlainObject(raw.draft)) {
      const draft = raw.draft as Record<string, unknown>;
      const created = typeof draft.createdAt === 'number' ? draft.createdAt : timestamp;
      this.draft = {
        taskId: typeof draft.taskId === 'string' ? draft.taskId : this.taskId,
        stageNumber: typeof draft.stageNumber === 'number' ? draft.stageNumber : 1,
        originInstruction: typeof draft.originInstruction === 'string' ? draft.originInstruction : this.originInstruction,
        outline: isPlainObject(draft.outline) ? deepClone(draft.outline as unknown as StageOutline) : null,
        text: typeof draft.text === 'string' ? draft.text : '',
        planningCompleted: draft.planningCompleted === true,
        draftingCompleted: draft.draftingCompleted === true,
        finalReviewCompleted: draft.finalReviewCompleted === true,
        createdAt: created,
        updatedAt: typeof draft.updatedAt === 'number' ? draft.updatedAt : created,
      };
    }
    this.preparedTurn = isPlainObject(raw.preparedTurn)
      ? deepClone(raw.preparedTurn as unknown as ContinuationPreparedTurn)
      : null;
    this.pendingHostTurn = isPlainObject(raw.pendingHostTurn)
      ? deepClone(raw.pendingHostTurn as unknown as ContinuationPendingHostTurn)
      : null;
    this.finalReview = isPlainObject(raw.finalReview)
      ? deepClone(raw.finalReview as unknown as ContinuationFinalReviewResult)
      : null;
    this.fixEntries = Array.isArray(raw.pendingFixes)
      ? buildFixEntries(raw.pendingFixes as AgentPendingFix[], timestamp)
      : [];
    this.runStageCount = typeof raw.runStageCount === 'number' ? raw.runStageCount : 0;
    this.stageBudgetBaseCount =
      typeof raw.stageBudgetBaseCount === 'number' ? raw.stageBudgetBaseCount : undefined;
    return this.exportSnapshot();
  }

  async persist(): Promise<ContinuationSessionSnapshot> {
    const snapshot = this.exportSnapshot();
    if (this.storage) await this.storage.save(snapshot);
    return snapshot;
  }

  async restore(chatIdentity?: string): Promise<boolean> {
    if (!this.storage) return false;
    const identity = chatIdentity ?? this.chatIdentity;
    const loaded = await this.storage.load(identity);
    if (!loaded) return false;
    this.restoreSnapshot(loaded);
    return true;
  }
}
