import { isLorebookReadAbortedError_ACU, isStrictLorebookReadError_ACU, normalizeSafePreflightSummary_ACU, summarizeLorebookRuntimeError_ACU, summarizeStrictLorebookReadError_ACU } from '../../../shared/lorebook-read-error';

export type PlotRuntimePhase_ACU =
  | 'clear_final_generation_greenlights'
  | 'build_shared_context'
  | 'resolve_agent_availability'
  | 'execute_tasks'
  | 'persist_plot';

export const PLOT_RUNTIME_PHASES_ACU: readonly PlotRuntimePhase_ACU[] = [
  'clear_final_generation_greenlights',
  'build_shared_context',
  'resolve_agent_availability',
  'execute_tasks',
  'persist_plot',
];

export function isPlotRuntimePhase_ACU(value: unknown): value is PlotRuntimePhase_ACU {
  return typeof value === 'string' && (PLOT_RUNTIME_PHASES_ACU as readonly string[]).includes(value);
}

export class PlotStageError_ACU extends Error {
  readonly phase: PlotRuntimePhase_ACU;
  readonly cause?: unknown;

  constructor(phase: PlotRuntimePhase_ACU, message: string, cause?: unknown) {
    super(message);
    this.name = 'PlotStageError_ACU';
    this.phase = phase;
    this.cause = cause;
  }
}

export function isPlotStageError_ACU(error: unknown): error is PlotStageError_ACU {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; phase?: unknown };
  return candidate.name === 'PlotStageError_ACU' && isPlotRuntimePhase_ACU(candidate.phase);
}

export function summarizePlotStageErrorCause_ACU(cause: unknown) {
  if (cause && typeof cause === 'object' && typeof (cause as { category?: unknown }).category === 'string') {
    const normalized = normalizeSafePreflightSummary_ACU(cause);
    if (Object.keys(normalized).length > 0) return normalized;
  }
  if (isStrictLorebookReadError_ACU(cause)) {
    return { category: 'strict_lorebook_read', ...summarizeStrictLorebookReadError_ACU(cause) };
  }
  if (isLorebookReadAbortedError_ACU(cause)) return { category: 'aborted' };
  if (cause && typeof cause === 'object') {
    const name = (cause as { name?: unknown }).name;
    if (typeof name === 'string' && name) return { category: 'known', name };
  }
  const summarized = summarizeLorebookRuntimeError_ACU(cause);
  if (summarized) return summarized;
  return { category: 'unknown' };
}

export function summarizePlotStageError_ACU(error: unknown) {
  if (!isPlotStageError_ACU(error)) return null;
  return {
    category: 'stage',
    phase: error.phase,
    cause: summarizePlotStageErrorCause_ACU(error.cause),
  };
}
