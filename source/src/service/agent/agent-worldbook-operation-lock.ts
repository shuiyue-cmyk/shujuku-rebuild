
let agentWorldbookOperationQueue_ACU: Promise<void> = Promise.resolve();

export function runExclusiveAgentWorldbookOperation_ACU<T>(operation: () => Promise<T>): Promise<T> {
  const result = agentWorldbookOperationQueue_ACU.then(() => operation());
  agentWorldbookOperationQueue_ACU = result.then((): void => undefined, (): void => undefined);
  return result;
}
