const processedMessages = new WeakSet<object>();
const pendingHashes = new WeakMap<object, string>();

function isMessageObject(message: unknown): message is Record<string, any> {
  return !!message && typeof message === 'object';
}

function stripLegacyMarkers(message: Record<string, any>): void {
  if ('_plot_processed' in message) delete message._plot_processed;
  if ('_qrf_plot_pending_hash' in message) delete message._qrf_plot_pending_hash;
}

export function isPlotMessageProcessed_ACU(message: unknown): boolean {
  return isMessageObject(message) && processedMessages.has(message);
}

export function markPlotMessageProcessed_ACU(message: unknown): void {
  if (!isMessageObject(message)) return;
  stripLegacyMarkers(message);
  processedMessages.add(message);
}

export function clearPlotMessageProcessed_ACU(message: unknown): void {
  if (isMessageObject(message)) processedMessages.delete(message);
}

export function getPlotPendingHash_ACU(message: unknown): string | undefined {
  return isMessageObject(message) ? pendingHashes.get(message) : undefined;
}

export function setPlotPendingHash_ACU(message: unknown, hash: string): void {
  if (!isMessageObject(message)) return;
  stripLegacyMarkers(message);
  pendingHashes.set(message, hash);
}

export function clearPlotPendingHash_ACU(message: unknown): void {
  if (isMessageObject(message)) pendingHashes.delete(message);
}
