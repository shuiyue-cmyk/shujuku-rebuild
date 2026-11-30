import type { ContinuationInternalAiRequestIdentity_ACU } from './model';

interface InternalRequestRecord_ACU {
  identity: ContinuationInternalAiRequestIdentity_ACU;
  mainApiInvocationActive: boolean;
  generationSeq: number | null;
  expiresAt: number;
}

const INTERNAL_REQUEST_TTL_MS_ACU = 60_000;
const requestsById_ACU = new Map<string, InternalRequestRecord_ACU>();

function purgeExpiredRequests_ACU(now = Date.now()): void {
  for (const [requestId, record] of requestsById_ACU) {
    if (record.expiresAt <= now) requestsById_ACU.delete(requestId);
  }
}

export function beginContinuationInternalAiRequest_ACU(identity: ContinuationInternalAiRequestIdentity_ACU): void {
  purgeExpiredRequests_ACU();
  if (requestsById_ACU.has(identity.requestId)) {
    throw new Error(`重复的 continuation 内部请求 ID: ${identity.requestId}`);
  }
  requestsById_ACU.set(identity.requestId, { identity, mainApiInvocationActive: false, generationSeq: null, expiresAt: Date.now() + INTERNAL_REQUEST_TTL_MS_ACU });
}

export function beginContinuationInternalAiMainApiInvocation_ACU(requestId: string): void {
  const record = requestsById_ACU.get(requestId);
  if (!record) return;
  record.mainApiInvocationActive = true;
  record.expiresAt = Date.now() + INTERNAL_REQUEST_TTL_MS_ACU;
}

export function endContinuationInternalAiMainApiInvocation_ACU(requestId: string): void {
  const record = requestsById_ACU.get(requestId);
  if (record) record.mainApiInvocationActive = false;
}

export function settleContinuationInternalAiRequest_ACU(requestId: string): void {
  const record = requestsById_ACU.get(requestId);
  if (!record) return;
  if (record.generationSeq === null) requestsById_ACU.delete(requestId);
  else record.expiresAt = Date.now() + INTERNAL_REQUEST_TTL_MS_ACU;
}

export function bindContinuationInternalAiGenerationStarted_ACU(generationSeq: number): ContinuationInternalAiRequestIdentity_ACU | null {
  purgeExpiredRequests_ACU();
  const candidates = [...requestsById_ACU.values()].filter(record => record.mainApiInvocationActive && record.generationSeq === null);
  if (candidates.length !== 1) return null;
  const record = candidates[0];
  record.generationSeq = generationSeq;
  record.expiresAt = Date.now() + INTERNAL_REQUEST_TTL_MS_ACU;
  return record.identity;
}

export function consumeContinuationInternalAiGenerationEnded_ACU(generationSeq: number | undefined): ContinuationInternalAiRequestIdentity_ACU | null {
  if (generationSeq === undefined) return null;
  purgeExpiredRequests_ACU();
  const match = [...requestsById_ACU.values()].find(record => record.generationSeq === generationSeq);
  if (!match) return null;
  requestsById_ACU.delete(match.identity.requestId);
  return match.identity;
}

export function resetContinuationInternalAiEventRegistryForTests_ACU(): void {
  requestsById_ACU.clear();
}
