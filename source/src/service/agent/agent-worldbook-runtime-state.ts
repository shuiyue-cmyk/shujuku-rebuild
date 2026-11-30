import type { AgentWorldbookControl_ACU } from '../../shared/models/agent-worldbook-model';

let revision = 0;
let loadedControl: AgentWorldbookControl_ACU | null = null;
let loaded = false;
let nativeFallback = false;

export function getAgentWorldbookRuntimeRevision_ACU(): number {
  return revision;
}

export function getLoadedAgentWorldbookControl_ACU(): AgentWorldbookControl_ACU | null {
  return loadedControl ? JSON.parse(JSON.stringify(loadedControl)) : null;
}

export function isAgentWorldbookRuntimeEnabled_ACU(): boolean {
  return loadedControl?.enabled === true && loadedControl.mode === 'agent';
}

export function isAgentWorldbookRuntimeControlLoaded_ACU(): boolean {
  return loaded;
}

export function setLoadedAgentWorldbookControl_ACU(
  control: AgentWorldbookControl_ACU | null,
  expectedRevision: number,
  invalidatePendingReads = false,
  markLoaded = true,
): boolean {
  if (revision !== expectedRevision) return false;
  loadedControl = control ? JSON.parse(JSON.stringify(control)) : null;
  loaded = markLoaded;
  if (invalidatePendingReads) revision += 1;
  return true;
}

export function resetAgentWorldbookRuntime_ACU(): void {
  revision += 1;
  loadedControl = null;
  loaded = false;
  nativeFallback = false;
}

export function isAgentWorldbookNativeFallback_ACU(): boolean {
  return nativeFallback;
}

export function setAgentWorldbookNativeFallback_ACU(value: boolean): void {
  nativeFallback = value;
}
