import { storeToRefs } from 'pinia';
import { useDevOptionsStore } from '../stores/dev-options-store';
import type { ExtraPromptKind_ACU, ScopeGuardTarget_ACU } from '../../service/ai/scope-guard-prompt';

export function useDevOptions() {
  const store = useDevOptionsStore();
  const {
    developerOptionsEnabled,
    plotAdvanced,
    warnLogEnabled,
    apiReconfirm,
    scopeGuardPrompt,
    extraPrompts,
    scopeGuardTargets,
  } = storeToRefs(store);
  return {
    developerOptionsEnabled,
    setDeveloperOptionsEnabled: (enabled: boolean) => store.setDeveloperOptionsEnabled(enabled),
    plotAdvanced,
    setPlotAdvanced: (enabled: boolean) => store.setPlotAdvanced(enabled),
    warnLogEnabled,
    setWarnLogEnabled: (enabled: boolean) => store.setWarnLogEnabled(enabled),
    apiReconfirm,
    setApiReconfirm: (enabled: boolean) => store.setApiReconfirm(enabled),
    scopeGuardPrompt,
    setScopeGuardPrompt: (enabled: boolean) => store.setScopeGuardPrompt(enabled),
    extraPrompts,
    setExtraPromptKind: (kind: ExtraPromptKind_ACU, enabled: boolean) => store.setExtraPromptKind(kind, enabled),
    scopeGuardTargets,
    setScopeGuardTarget: (target: ScopeGuardTarget_ACU, enabled: boolean) => store.setScopeGuardTarget(target, enabled),
    refresh: () => store.refresh(),
  };
}
