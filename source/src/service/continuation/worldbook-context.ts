import { getCurrentCharacterWorldbookBinding_ACU } from '../../data/gateways/character-gateway';
import { getActiveWorldbookNamesForFill_ACU } from '../../data/gateways/worldbook-gateway';
import { getIsolationPrefix_ACU, getInjectionTargetLorebook_ACU } from '../worldbook/injection-engine-state';
import { buildCombinedWorldbookContentByStrategy_ACU, getLorebookEntriesByNames_ACU } from '../worldbook/pipeline';
import { getCurrentWorldbookConfig_ACU } from '../settings/settings-readers';
import { logWarn_ACU } from '../../shared/utils';

export interface ContinuationWorldbookAdapterDependencies_ACU {
  resolveRelevantBookNames: () => Promise<string[]>;
  resolveInjectionTarget: () => Promise<string | null>;
  getIsolationPrefix: () => string;
  buildRelevantWorldbookContent: (options: Record<string, unknown>) => Promise<string>;
  readLorebookEntries: (bookNames: string[]) => Promise<Record<string, unknown[]>>;
  logReadFailure: (phase: 'background' | 'history') => void;
}

const AM_CODE_PATTERN_ACU = /^AM\d+$/i;

export function normalizeAmCode_ACU(value: unknown): string | null {
  const code = String(value ?? '').trim().toUpperCase();
  return AM_CODE_PATTERN_ACU.test(code) ? code : null;
}

export function normalizeGeneratedComment_ACU(entry: Record<string, unknown>, isolationPrefix: string): string {
  const raw = String(entry.comment ?? entry.name ?? '').trim();
  return isolationPrefix && raw.startsWith(isolationPrefix) ? raw.slice(isolationPrefix.length) : raw;
}

export function isSummaryIndexEntryComment_ACU(comment: string): boolean {
  return /^TavernDB-ACU-CustomExport-纪要索引(?:-[1-9]\d*)?$/.test(comment);
}

export function isSummaryEntryComment_ACU(comment: string): boolean {
  return /^(?:总结条目|小总结条目)\d+$/.test(comment);
}

function isGeneratedEntryComment_ACU(comment: string): boolean {
  return isSummaryIndexEntryComment_ACU(comment) || isSummaryEntryComment_ACU(comment);
}

export async function resolveRelevantBookNames_ACU(): Promise<string[]> {
  const config = getCurrentWorldbookConfig_ACU();
  if (config?.source === 'manual') {
    const manualSelection: unknown[] = Array.isArray(config.manualSelection)
      ? config.manualSelection
      : [];
    return [...new Set(manualSelection
      .map((name: unknown) => String(name ?? '').trim())
      .filter(Boolean))];
  }
  if (config?.source === 'active') {
    return await getActiveWorldbookNamesForFill_ACU();
  }
  return (await getCurrentCharacterWorldbookBinding_ACU()).orderedNames;
}

const defaultDependencies_ACU: ContinuationWorldbookAdapterDependencies_ACU = {
  resolveRelevantBookNames: resolveRelevantBookNames_ACU,
  resolveInjectionTarget: () => getInjectionTargetLorebook_ACU(),
  getIsolationPrefix: () => getIsolationPrefix_ACU(),
  buildRelevantWorldbookContent: options => buildCombinedWorldbookContentByStrategy_ACU(options),
  readLorebookEntries: bookNames => getLorebookEntriesByNames_ACU(bookNames),
  logReadFailure: phase => logWarn_ACU('[Continuation] 世界书只读失败。', { phase, error: { category: 'read_failed' } }),
};

export class ContinuationWorldbookContext_ACU {
  constructor(private readonly dependencies: ContinuationWorldbookAdapterDependencies_ACU = defaultDependencies_ACU) {}

  async readRelevantBackground(scanText: string): Promise<string> {
    try {
      const bookNames = await this.dependencies.resolveRelevantBookNames();
      if (!bookNames.length) return '';
      const isolationPrefix = this.dependencies.getIsolationPrefix();
      return await this.dependencies.buildRelevantWorldbookContent({
        logPrefix: '[Continuation]',
        bookNames,
        baseScanText: typeof scanText === 'string' ? scanText : '',
        excludeEntry: (entry: Record<string, unknown>) => isGeneratedEntryComment_ACU(normalizeGeneratedComment_ACU(entry, isolationPrefix)),
        formatEntry: (entry: Record<string, unknown>) => String(entry.content ?? '').trim(),
      });
    } catch {
      this.dependencies.logReadFailure('background');
      return '';
    }
  }
}
