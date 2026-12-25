/**
 * domain/plot/plot-rate-guard.ts — Instance-scoped cooldown guard for plot progression runs.
 *
 * Zero global mutable state, injectable clock for deterministic tests.
 */

import { SYSTEM_CLOCK, type Clock } from '../../core/contracts';

export interface PlotRateGuardOptions {
  readonly clock?: Clock;
}

export interface PlotRateLimitDecision {
  readonly allowed: boolean;
  readonly remainingMs: number;
}

export class PlotRateGuard {
  private readonly clock: Clock;
  private lastRunAt: number | null = null;

  constructor(options: PlotRateGuardOptions = {}) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
  }

  canRun(rateLimitMs: number): PlotRateLimitDecision {
    if (!Number.isFinite(rateLimitMs) || rateLimitMs <= 0 || this.lastRunAt === null) {
      return { allowed: true, remainingMs: 0 };
    }
    const elapsed = Math.max(0, this.clock.now() - this.lastRunAt);
    if (elapsed >= rateLimitMs) {
      return { allowed: true, remainingMs: 0 };
    }
    return {
      allowed: false,
      remainingMs: Math.ceil(rateLimitMs - elapsed),
    };
  }

  recordRun(): void {
    this.lastRunAt = this.clock.now();
  }

  reset(): void {
    this.lastRunAt = null;
  }
}
