import { clickRegenerateButton_ACU, clickSendButton_ACU, setSendTextareaValue_ACU, triggerHostGenerate_ACU } from '../../shared/host-input';
import { SillyTavern_API_ACU } from '../../shared/host-api';

export type ContinuationHostRetryMode_ACU = 'regenerate' | 'generate';

export interface ContinuationHostTurnAdapter_ACU {
  send(instruction: string): boolean;
  retryGeneration(mode: ContinuationHostRetryMode_ACU): boolean;
  stopGeneration(): void;
}

export class SillyTavernHostTurnAdapter_ACU implements ContinuationHostTurnAdapter_ACU {
  send(instruction: string): boolean {
    if (typeof instruction !== 'string' || !instruction.trim()) return false;
    if (!setSendTextareaValue_ACU(instruction)) return false;
    return clickSendButton_ACU();
  }

  retryGeneration(mode: ContinuationHostRetryMode_ACU): boolean {
    return mode === 'regenerate' ? clickRegenerateButton_ACU() : triggerHostGenerate_ACU('normal');
  }

  stopGeneration(): void {
    if (typeof SillyTavern_API_ACU?.stopGeneration !== 'function') return;
    SillyTavern_API_ACU.stopGeneration();
  }
}
