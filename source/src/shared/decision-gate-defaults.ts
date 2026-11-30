
export const DEFAULT_DECISION_MODEL_ACU = '~typesafe/jev-latest';
export const DEFAULT_SILICONFLOW_DECISION_MODEL_ACU = 'SemIf';
export const DEFAULT_DECISION_THRESHOLD_ACU = 50;

export function buildDefaultDecisionGateSettings_ACU() {
  return {
    enabled: false,
    provider: 'openrouter' as const,
    apiKey: '',
    model: DEFAULT_DECISION_MODEL_ACU,
    siliconflowApiKey: '',
    siliconflowModel: DEFAULT_SILICONFLOW_DECISION_MODEL_ACU,
    threshold: DEFAULT_DECISION_THRESHOLD_ACU,
  };
}
