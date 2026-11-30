import { resolveLorebookNameFromList_ACU, listLorebooks_ACU } from '../../data/gateways/worldbook-gateway';
import type { LorebookReadContext_ACU } from './read-context';

export interface LorebookReadTarget_ACU {
  requestedName: string;
  hostName: string | null;
}


export async function resolveLorebookReadTargets_ACU(
  context: LorebookReadContext_ACU | undefined,
  requestedNames: Iterable<string>,
): Promise<LorebookReadTarget_ACU[]> {
  const seenRequested = new Set<string>();
  const seenHosts = new Set<string>();
  const targets: LorebookReadTarget_ACU[] = [];
  for (const raw of requestedNames) {
    const requested = String(raw ?? '').trim();
    if (!requested || seenRequested.has(requested)) continue;
    seenRequested.add(requested);
    let hostName: string | null = null;
    if (context) {
      hostName = await context.resolveBookName(requested);
    } else {
      hostName = resolveLorebookNameFromList_ACU(requested, await listLorebooks_ACU());
    }
    if (hostName && seenHosts.has(hostName)) continue;
    if (hostName) seenHosts.add(hostName);
    targets.push({ requestedName: requested, hostName });
  }
  return targets;
}

export function buildTableCandidateScope_ACU(collectors: Array<() => Iterable<string>>): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const collect of collectors) {
    for (const raw of collect()) {
      const name = String(raw ?? '').trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
  }
  return names;
}

export async function collectAsyncTableCandidateScope_ACU(
  collectors: Array<() => Promise<Iterable<string>> | Iterable<string>>,
): Promise<string[]> {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const collect of collectors) {
    let values: Iterable<string>;
    try {
      values = await collect();
    } catch {
      continue;
    }
    for (const raw of values) {
      const name = String(raw ?? '').trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
  }
  return names;
}
