import type { ContinuationHostGenerationBridge_ACU } from './host-generation-bridge';

let activeBridge_ACU: ContinuationHostGenerationBridge_ACU | null = null;

export function registerContinuationHostGenerationBridge_ACU(bridge: ContinuationHostGenerationBridge_ACU): () => void {
  activeBridge_ACU = bridge;
  return () => {
    if (activeBridge_ACU === bridge) activeBridge_ACU = null;
  };
}

export function getContinuationHostGenerationBridge_ACU(): ContinuationHostGenerationBridge_ACU | null {
  return activeBridge_ACU;
}

export function resetContinuationHostGenerationBridgeForTests_ACU(): void {
  activeBridge_ACU = null;
}
