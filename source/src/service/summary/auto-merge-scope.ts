import * as runtimeStateManager from '../runtime/state-manager';

export function getAutoMergedOrderScopeKey_ACU(summaryKey: string): string {
  const chatKey = (runtimeStateManager as any).currentChatFileIdentifier_ACU || '';
  const isolationGetter = (runtimeStateManager as any).getCurrentIsolationKey_ACU;
  const isolationKey = typeof isolationGetter === 'function' ? isolationGetter() : '';
  return JSON.stringify([
    String(chatKey),
    String(isolationKey || ''),
    String(summaryKey || ''),
  ]);
}
