
import type { AgentDelegationOutcome_ACU } from './agent-model';

export interface AgentRunLedgerSnapshot_ACU {
  delegationsUsed: number;
  perAgent: Record<string, number>;
  outcomes: AgentDelegationOutcome_ACU[];
}

export const AGENT_FINAL_REVIEW_STATUSES_ACU = ['not_started', 'reviewing', 'feedback_ready', 'consumed'] as const;
export type AgentFinalReviewStatus_ACU = typeof AGENT_FINAL_REVIEW_STATUSES_ACU[number];

export interface AgentFinalReviewResumeState_ACU {
  status: AgentFinalReviewStatus_ACU;
  candidateFingerprint: string;
  candidateSummary: string;
  feedback: string;
}

export interface AgentRunResumeState_ACU {
  taskId: string;
  cursorKey: string;
  nextIteration: number;
  ledger: AgentRunLedgerSnapshot_ACU;
  finalReview: AgentFinalReviewResumeState_ACU;
}

const statesByChat_ACU = new Map<string, AgentRunResumeState_ACU>();

function cloneFinalReviewState_ACU(value: Partial<AgentFinalReviewResumeState_ACU> | undefined): AgentFinalReviewResumeState_ACU {
  const status = value?.status;
  return {
    status: (AGENT_FINAL_REVIEW_STATUSES_ACU as readonly string[]).includes(status ?? '') ? status as AgentFinalReviewStatus_ACU : 'not_started',
    candidateFingerprint: typeof value?.candidateFingerprint === 'string' ? value.candidateFingerprint : '',
    candidateSummary: typeof value?.candidateSummary === 'string' ? value.candidateSummary : '',
    feedback: typeof value?.feedback === 'string' ? value.feedback : '',
  };
}

export function saveAgentRunState_ACU(chatIdentity: string, state: AgentRunResumeState_ACU): void {
  if (!chatIdentity) return;
  statesByChat_ACU.set(chatIdentity, {
    taskId: state.taskId,
    cursorKey: state.cursorKey,
    nextIteration: state.nextIteration,
    ledger: {
      delegationsUsed: state.ledger.delegationsUsed,
      perAgent: { ...state.ledger.perAgent },
      outcomes: state.ledger.outcomes.map(outcome => ({ ...outcome })),
    },
    finalReview: cloneFinalReviewState_ACU(state.finalReview),
  });
}

export function readAgentRunState_ACU(chatIdentity: string, taskId: string, cursorKey: string): AgentRunResumeState_ACU | null {
  const cached = statesByChat_ACU.get(chatIdentity);
  if (!cached) return null;
  if (cached.taskId !== taskId || cached.cursorKey !== cursorKey) {
    statesByChat_ACU.delete(chatIdentity);
    return null;
  }
  return {
    taskId: cached.taskId,
    cursorKey: cached.cursorKey,
    nextIteration: cached.nextIteration,
    ledger: {
      delegationsUsed: cached.ledger.delegationsUsed,
      perAgent: { ...cached.ledger.perAgent },
      outcomes: cached.ledger.outcomes.map(outcome => ({ ...outcome })),
    },
    finalReview: cloneFinalReviewState_ACU(cached.finalReview),
  };
}

export function clearAgentRunState_ACU(chatIdentity: string): void {
  statesByChat_ACU.delete(chatIdentity);
}

export function resetAgentRunCacheForTests_ACU(): void {
  statesByChat_ACU.clear();
}
