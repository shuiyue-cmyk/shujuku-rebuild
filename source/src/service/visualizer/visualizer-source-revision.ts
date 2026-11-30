import {
  currentChatFileIdentifier_ACU,
  currentJsonTableData_ACU,
  getCurrentIsolationKey_ACU,
} from '../runtime/state-manager';

let nextDataRevisionId_ACU = 1;
const dataRevisionIdByObject_ACU = new WeakMap<object, number>();

function dataRevisionId_ACU(data: unknown): number {
  if (!data || typeof data !== 'object') return 0;
  const cached = dataRevisionIdByObject_ACU.get(data as object);
  if (cached !== undefined) return cached;
  nextDataRevisionId_ACU += 1;
  dataRevisionIdByObject_ACU.set(data as object, nextDataRevisionId_ACU);
  return nextDataRevisionId_ACU;
}

export function readVisualizerSourceRevision_ACU(): string {
  const context = `${String(currentChatFileIdentifier_ACU || '')}::${String(getCurrentIsolationKey_ACU() || '')}`;
  return `${context}#${dataRevisionId_ACU(currentJsonTableData_ACU)}`;
}
