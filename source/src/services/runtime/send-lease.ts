/**
 * Send/generation lease coordination.
 *
 * A send lease is captured before any async send-time work (plot planning,
 * decision recall, auto-loop, table fill). Chat switches, host stops and newer
 * sends invalidate earlier leases so stale work can detect it lost ownership.
 */

export type SendOperationKind = 'plot' | 'auto-loop' | 'table-fill' | 'optimization';

export interface SendLease {
  readonly id: number;
  readonly chatId: string;
  readonly isolationKey: string;
  readonly chatEpoch: number;
  readonly hostStopSeq: number;
  readonly createdAt: number;
}

export interface SendLeaseCaptureInput {
  chatId?: string;
  isolationKey?: string;
  hostStopSeq?: number;
}

export interface SendLeaseScope {
  chatId?: string;
  isolationKey?: string;
}

export interface SendLeaseManagerOptions {
  now?: () => number;
}

export class SendLeaseManager {
  private readonly now: () => number;
  private nextLeaseId = 0;
  private chatEpoch = 0;
  private hostStopSeq = 0;
  private activeLease: SendLease | null = null;
  private stopReason: string | null = null;
  private activeOperation: { kind: SendOperationKind; id: number } | null = null;
  private nextOperationId = 0;

  constructor(options: SendLeaseManagerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  /** Issues a fresh lease, superseding any previous in-flight send. */
  capture(input: SendLeaseCaptureInput = {}): SendLease {
    this.nextLeaseId += 1;
    const hostStopSeq = Number.isFinite(Number(input.hostStopSeq))
      ? Math.max(0, Math.trunc(Number(input.hostStopSeq)))
      : this.hostStopSeq + 1;
    this.hostStopSeq = Math.max(this.hostStopSeq, hostStopSeq);
    const lease: SendLease = {
      id: this.nextLeaseId,
      chatId: String(input.chatId ?? ''),
      isolationKey: String(input.isolationKey ?? ''),
      chatEpoch: this.chatEpoch,
      hostStopSeq,
      createdAt: this.now(),
    };
    this.activeLease = lease;
    this.stopReason = null;
    return lease;
  }

  current(): SendLease | null {
    return this.activeLease;
  }

  isActive(): boolean {
    return this.activeLease !== null;
  }

  /** True while `lease` is the active lease for the current chat epoch and no stop occurred. */
  isCurrent(lease: SendLease | null | undefined): boolean {
    if (!lease || !this.activeLease) return false;
    if (this.stopReason !== null) return false;
    return this.activeLease.id === lease.id && lease.chatEpoch === this.chatEpoch;
  }

  /** Checks lease ownership plus optional chat/isolation scope equality. */
  isValidFor(lease: SendLease | null | undefined, scope: SendLeaseScope = {}): boolean {
    if (!this.isCurrent(lease)) return false;
    if (scope.chatId !== undefined && scope.chatId !== lease!.chatId) return false;
    if (scope.isolationKey !== undefined && scope.isolationKey !== lease!.isolationKey) return false;
    return true;
  }

  release(lease?: SendLease | null): void {
    if (!this.activeLease) return;
    if (lease && this.activeLease.id !== lease.id) return;
    this.activeLease = null;
  }

  invalidate(reason = 'invalidated'): void {
    this.activeLease = null;
    this.stopReason = reason;
    this.hostStopSeq += 1;
  }

  onChatChanged(): void {
    this.chatEpoch += 1;
    this.activeLease = null;
    this.stopReason = 'chat_changed';
  }

  onGenerationStopped(): void {
    this.invalidate('generation_stopped');
  }

  /**
   * Non-reentrant operation guard for plot/auto-loop/table-fill/optimization work.
   * Returns a release function when acquired, or null when another operation owns the lease.
   */
  beginOperation(kind: SendOperationKind): (() => void) | null {
    if (this.activeOperation) return null;
    this.nextOperationId += 1;
    const id = this.nextOperationId;
    this.activeOperation = { kind, id };
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.activeOperation && this.activeOperation.id === id) this.activeOperation = null;
    };
  }

  getActiveOperation(): SendOperationKind | null {
    return this.activeOperation?.kind ?? null;
  }

  getChatEpoch(): number {
    return this.chatEpoch;
  }

  getHostStopSeq(): number {
    return this.hostStopSeq;
  }

  getStopReason(): string | null {
    return this.stopReason;
  }

  reset(): void {
    this.activeLease = null;
    this.activeOperation = null;
    this.stopReason = null;
  }

  dispose(): void {
    this.reset();
  }
}
