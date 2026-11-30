export type TemplateRuntimeChangeSubscriber_ACU = () => void;

const subscribers_ACU = new Set<TemplateRuntimeChangeSubscriber_ACU>();

export function notifyTemplateRuntimeCommitted_ACU(): void {
  for (const subscriber of subscribers_ACU) {
    try {
      subscriber();
    } catch {
    }
  }
}

export function subscribeTemplateRuntimeChanges_ACU(
  subscriber: TemplateRuntimeChangeSubscriber_ACU,
): () => void {
  subscribers_ACU.add(subscriber);
  return () => subscribers_ACU.delete(subscriber);
}

export function getTemplateRuntimeChangeSubscriberCountForTests_ACU(): number {
  return subscribers_ACU.size;
}
