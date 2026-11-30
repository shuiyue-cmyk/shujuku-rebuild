export interface AgentWorldbookRankingCandidate_ACU {
  keys: string[];
  comment: string;
  description: string;
  triggerWhen: string;
}

export interface AgentWorldbookRankingQuery_ACU {
  userInput: string;
  recentContext: string;
  taskContext: string;
}

function normalizeText_ACU(value: unknown): string {
  return String(value || '').trim().toLocaleLowerCase();
}

function extractRankingTerms_ACU(value: unknown): Set<string> {
  const text = normalizeText_ACU(value);
  const terms = new Set<string>();
  for (const word of text.match(/[a-z0-9][a-z0-9_-]*/g) || []) {
    if (word.length >= 2) terms.add(word);
  }
  for (const segment of text.match(/[\u3400-\u9fff]+/g) || []) {
    for (let index = 0; index < segment.length - 1; index++) {
      terms.add(segment.slice(index, index + 2));
    }
  }
  return terms;
}

function hasPreparedTermOverlap_ACU(queryTerms: Set<string>, fieldValue: unknown): boolean {
  const fieldTerms = extractRankingTerms_ACU(fieldValue);
  for (const term of fieldTerms) {
    if (queryTerms.has(term)) return true;
  }
  return false;
}

interface PreparedRankingQuery_ACU {
  userInput: Set<string>;
  recentContext: Set<string>;
  taskContext: Set<string>;
}

function prepareRankingQuery_ACU(query: AgentWorldbookRankingQuery_ACU): PreparedRankingQuery_ACU {
  return {
    userInput: extractRankingTerms_ACU(query.userInput),
    recentContext: extractRankingTerms_ACU(query.recentContext),
    taskContext: extractRankingTerms_ACU(query.taskContext),
  };
}

function scoreCandidate_ACU(candidate: AgentWorldbookRankingCandidate_ACU, query: PreparedRankingQuery_ACU): number {
  const userInput = query.userInput;
  const recentContext = query.recentContext;
  const taskContext = query.taskContext;
  let score = 0;

  for (const rawKey of candidate.keys || []) {
    if (hasPreparedTermOverlap_ACU(userInput, rawKey)) score += 100;
    if (hasPreparedTermOverlap_ACU(recentContext, rawKey)) score += 50;
    if (hasPreparedTermOverlap_ACU(taskContext, rawKey)) score += 50;
  }
  if (hasPreparedTermOverlap_ACU(userInput, candidate.comment)) score += 30;
  if (hasPreparedTermOverlap_ACU(recentContext, candidate.comment)) score += 15;
  if (hasPreparedTermOverlap_ACU(taskContext, candidate.comment)) score += 15;
  if (hasPreparedTermOverlap_ACU(userInput, candidate.triggerWhen)) score += 20;
  if (hasPreparedTermOverlap_ACU(recentContext, candidate.triggerWhen)) score += 10;
  if (hasPreparedTermOverlap_ACU(taskContext, candidate.triggerWhen)) score += 10;
  if (hasPreparedTermOverlap_ACU(userInput, candidate.description)) score += 10;
  if (hasPreparedTermOverlap_ACU(recentContext, candidate.description)) score += 5;
  if (hasPreparedTermOverlap_ACU(taskContext, candidate.description)) score += 5;
  return score;
}

export function rankAgentWorldbookCandidates_ACU<T extends AgentWorldbookRankingCandidate_ACU>(
  candidates: readonly T[],
  query: AgentWorldbookRankingQuery_ACU,
): T[] {
  const prepared = prepareRankingQuery_ACU(query);
  return candidates
    .map((candidate, index) => ({ candidate, index, score: scoreCandidate_ACU(candidate, prepared) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(item => item.candidate);
}
