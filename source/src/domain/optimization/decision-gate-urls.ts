/**
 * domain/optimization/decision-gate-urls.ts — Re-exports shared DecisionApiClient
 * constants & class from `domain/recall/decision-api-client` for `domain/optimization`,
 * plus the correct Decision/SystemOne content-quality request-body builder.
 *
 * Protocol note (d681465c `buildDecisionRequestBody_ACU`): the real decision
 * endpoints expect `{ model, state, questions: { quality: { type: 'choice',
 * instructions, criteria } } }` — NOT `{ input, choices }`. The recall-side
 * `buildContentQualityDecisionBody` still emits the wrong shape, so the
 * optimization domain builds its body here and posts it via
 * `DecisionApiClient.postDecisionJson` (Wave 3+ callers should reuse
 * `buildDecisionGateRequestBody` instead of hand-writing bodies).
 */

export {
  AIHUBMIX_DECISION_URL,
  DECISION_BAD_LABEL,
  DECISION_GOOD_LABEL,
  DECISION_QUALITY_QUESTION_KEY,
  DecisionApiClient,
  DEFAULT_AIHUBMIX_DECISION_MODEL,
  DEFAULT_OPENROUTER_DECISION_MODEL,
  DEFAULT_SILICONFLOW_DECISION_MODEL,
  interpretContentQualityDecisionResponse,
  OPENROUTER_DECISION_URL as OPENROUTER_DECISIONS_URL_EXPORT,
  SILICONFLOW_DECISION_URL,
} from '../recall/decision-api-client';
export type {
  ContentQualityDecisionResult,
  DecisionRequestConfig,
} from '../recall/decision-api-client';

export const DECISION_GATE_QUALITY_INSTRUCTIONS = '这篇文章写得好不好？';

export const DECISION_GATE_QUALITY_CRITERIA: Readonly<Record<string, string>> = {
  好: '这篇文章写得好',
  不好: '这篇文章写得不好',
};

export interface DecisionGateRequestBody {
  readonly model: string;
  readonly state: string;
  readonly questions: {
    readonly quality: {
      readonly type: 'choice';
      readonly instructions: string;
      readonly criteria: Readonly<Record<string, string>>;
    };
  };
}

/**
 * Builds the Decision/SystemOne request body for content-quality gating,
 * matching the d681465c baseline exactly (`state` + `instructions`/`criteria`).
 */
export function buildDecisionGateRequestBody(model: string, text: string): DecisionGateRequestBody {
  return {
    model,
    state: text,
    questions: {
      quality: {
        type: 'choice',
        instructions: DECISION_GATE_QUALITY_INSTRUCTIONS,
        criteria: { ...DECISION_GATE_QUALITY_CRITERIA },
      },
    },
  };
}

/** Alias kept for callers that look for a content-quality body builder in this domain. */
export const buildContentQualityDecisionRequestBody = buildDecisionGateRequestBody;

/**
 * Correct-protocol alias for the recall client's same-named builder.
 * Prefer `buildDecisionGateRequestBody` in new code.
 */
export const buildContentQualityDecisionBody = buildDecisionGateRequestBody;
