import { getLorebookEntries_ACU } from '../../data/gateways/worldbook-gateway';
import { createStrictLorebookReadError_ACU, getLorebookEntriesStrict_ACU, type StrictLorebookReadContext_ACU } from '../worldbook/pipeline';

export async function getAgentRuntimeLorebookEntries_ACU(
  bookName: string,
  readContext?: StrictLorebookReadContext_ACU,
): Promise<any[]> {
  if (!readContext) return getLorebookEntries_ACU(bookName);
  const result = await getLorebookEntriesStrict_ACU([bookName], {
    source: 'agent_runtime',
    validationPolicy: 'trusted_direct',
    runId: readContext.runId,
    context: readContext,
  });
  if (result.status !== 'success') throw createStrictLorebookReadError_ACU(result);
  return result.entriesByBook[bookName] || [];
}
