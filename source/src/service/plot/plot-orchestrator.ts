
import {
  _set_isProcessing_Plot_ACU
} from '../runtime/state-manager';
import {
  logDebug_ACU,
  logError_ACU,
  hashUserInput_ACU
} from '../../shared/utils';
import { clearPlotMessageProcessed_ACU, clearPlotPendingHash_ACU, isPlotMessageProcessed_ACU, markPlotMessageProcessed_ACU, setPlotPendingHash_ACU } from './plot-message-markers';


export interface PlotOrchestrationResult {
    finalMessage: string | null;
    skipped: boolean;
    aborted: boolean;
    manual: boolean;
    restoreText?: string;
    originalInputHash?: string;
}


export function prepareStrategy1Context_ACU(lastMessage: any): {
    messageToProcess: string;
    originalInputHash: string;
} | null {
    if (!lastMessage || !lastMessage.is_user || isPlotMessageProcessed_ACU(lastMessage)) {
        return null;
    }

    const messageToProcess = lastMessage.mes;
    if (!messageToProcess || !messageToProcess.trim()) {
        return null;
    }

    markPlotMessageProcessed_ACU(lastMessage);
    const originalInputHash = hashUserInput_ACU(messageToProcess);
    setPlotPendingHash_ACU(lastMessage, originalInputHash);
    logDebug_ACU('[剧情推进] [Plot] 为消息登记原始输入哈希（运行时标记，不落盘）:', originalInputHash);

    return { messageToProcess, originalInputHash };
}


export type PlanningFn = (userMessage: string, options: any) => Promise<string | null | { skipped?: boolean; aborted?: boolean; manual?: boolean; restoreText?: string; apiRetriesExhausted?: boolean }>;

export interface Strategy1Result {
    action: 'no_match' | 'planned' | 'aborted' | 'skipped' | 'failed';
    blocked?: boolean;
    apiRetriesExhausted?: boolean;
    finalMessage?: string;
    manual?: boolean;
    restoreText?: string;
    originalMessage?: string;
    lastMessageIndex?: number;
}

export interface Strategy2Result {
    action: 'skip' | 'planned' | 'aborted' | 'failed';
    blocked?: boolean;
    apiRetriesExhausted?: boolean;
    finalMessage?: string;
    manual?: boolean;
}


export async function orchestrateAfterCommandsStrategy1_ACU(
    lastMessage: any,
    lastMessageIndex: number,
    runPlanning: PlanningFn,
    runtimeOptions: Record<string, any> = {}
): Promise<Strategy1Result> {
    const context = prepareStrategy1Context_ACU(lastMessage);
    if (!context) {
        return { action: 'no_match' };
    }

    const { messageToProcess, originalInputHash } = context;

    _set_isProcessing_Plot_ACU(true);
    try {
        const finalMessage = await runPlanning(messageToProcess, {
            ...runtimeOptions,
            originalUserInput: messageToProcess,
            hasExistingUserMessage: true,
        });

        if (finalMessage && typeof finalMessage === 'object' && (finalMessage as any).apiRetriesExhausted === true) {
            return { action: 'failed', apiRetriesExhausted: true, originalMessage: messageToProcess, lastMessageIndex };
        }
        if (finalMessage && typeof finalMessage === 'object' && (finalMessage as any).blocked === true) {
            return { action: 'failed', blocked: true, originalMessage: messageToProcess, lastMessageIndex };
        }

        if (finalMessage && (finalMessage as any).skipped) {
            logDebug_ACU('[剧情推进] Planning skipped in Strategy 1 (duplicate).');
            return { action: 'skipped' };
        }

        if (finalMessage && (finalMessage as any).aborted) {
            logDebug_ACU('[剧情推进] Generation aborted by user in Strategy 1.');
            return {
                action: 'aborted',
                manual: (finalMessage as any).manual,
                restoreText: (finalMessage as any).restoreText ?? messageToProcess,
                originalMessage: messageToProcess,
                lastMessageIndex,
            };
        }

        if (finalMessage && typeof finalMessage === 'string') {
            return {
                action: 'planned',
                finalMessage,
                originalMessage: messageToProcess,
                lastMessageIndex,
            };
        }

        return { action: 'no_match' };
    } catch (error) {
        logError_ACU('[剧情推进] Error processing last chat message:', error);
        clearPlotMessageProcessed_ACU(lastMessage);
        clearPlotPendingHash_ACU(lastMessage);
        return { action: 'no_match' };
    } finally {
        _set_isProcessing_Plot_ACU(false);
    }
}


export async function orchestrateAfterCommandsStrategy2_ACU(
    textInBox: string,
    runPlanning: PlanningFn,
    runtimeOptions: Record<string, any> = {}
): Promise<Strategy2Result> {
    if (!textInBox || !String(textInBox).trim()) {
        return { action: 'skip' };
    }

    const originalInputText = String(textInBox);

    _set_isProcessing_Plot_ACU(true);
    try {
        const finalMessage = await runPlanning(originalInputText, {
            ...runtimeOptions,
            originalUserInput: originalInputText,
            hasExistingUserMessage: false,
        });

        if (finalMessage && typeof finalMessage === 'object' && (finalMessage as any).apiRetriesExhausted === true) {
            return { action: 'failed', apiRetriesExhausted: true };
        }
        if (finalMessage && typeof finalMessage === 'object' && (finalMessage as any).blocked === true) {
            return { action: 'failed', blocked: true };
        }

        if (finalMessage && (finalMessage as any).skipped) {
            logDebug_ACU('[剧情推进] Planning skipped in Strategy 2 (duplicate).');
            return { action: 'skip' };
        }

        if (finalMessage && (finalMessage as any).aborted) {
            logDebug_ACU('[剧情推进] Generation aborted by user in Strategy 2.');
            return { action: 'aborted', manual: (finalMessage as any).manual };
        }

        if (finalMessage && typeof finalMessage === 'string') {
            return { action: 'planned', finalMessage };
        }

        return { action: 'skip' };
    } catch (error) {
        logError_ACU('[剧情推进] Error processing textarea input (Strategy 2):', error);
        return { action: 'skip' };
    } finally {
        _set_isProcessing_Plot_ACU(false);
    }
}
