
import {
  PERIODIC_V2_FULL_CHECKPOINT_ROLL_STEP_AI_LAYERS_ACU,
  RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS_ACU,
} from '../../chat/chat-service';
import { registerMaterialCheckpointFloorSync_ACU, registerMaterialCheckpointRecoveryAdapter_ACU } from '../../chat/material-checkpoint-sync';
import { settings_ACU } from '../../runtime/state-manager';
import {
  assertSingleActiveContinuationCheckpoint_ACU,
  continuationCheckpointArtifact_ACU,
  graftContinuationCheckpoint_ACU,
  relocateContinuationCheckpoint_ACU,
} from './agent-module-frame';
import { agentModuleFrameDeps_ACU } from './agent-module-store';
import { logDebug_ACU } from '../../../shared/utils';

export interface TableCheckpointCadence_ACU {
  retainRecentLayers: number;
  bufferLayers: number;
  periodicStepLayers: number;
}

export function readTableCheckpointCadence_ACU(): TableCheckpointCadence_ACU {
  return {
    retainRecentLayers: settings_ACU.retainRecentLayers || 0,
    bufferLayers: RETAIN_RECENT_CHECKPOINT_BUFFER_LAYERS_ACU,
    periodicStepLayers: PERIODIC_V2_FULL_CHECKPOINT_ROLL_STEP_AI_LAYERS_ACU,
  };
}

function syncMaterialBaselinesToTableFloor_ACU(chat: unknown[], anchorIndex: number): void {
  const relocated = relocateContinuationCheckpoint_ACU(chat, anchorIndex, agentModuleFrameDeps_ACU());
  if (!relocated) {
    logDebug_ACU(`[续写资料] 基线未跟随表格 checkpoint 搬到楼层 ${anchorIndex}（该楼不是可见 AI 楼或本次无可折叠内容），沿用既有基线。`);
  }
}

let installed_ACU = false;

export function installMaterialCheckpointScheduler_ACU(): void {
  if (installed_ACU) return;
  installed_ACU = true;
  registerMaterialCheckpointFloorSync_ACU(syncMaterialBaselinesToTableFloor_ACU);
  const deps = agentModuleFrameDeps_ACU();
  registerMaterialCheckpointRecoveryAdapter_ACU({
    capture(message) {
      const continuation = continuationCheckpointArtifact_ACU(message, deps);
      if (!continuation) return null;
      return { continuation };
    },
    graftContinuation(message, artifact) {
      return graftContinuationCheckpoint_ACU(message, artifact as { swipeId: string; snapshot: import('./agent-model').AgentModuleSnapshot_ACU }, deps);
    },
    assertContinuation(chat) {
      return assertSingleActiveContinuationCheckpoint_ACU(chat, deps);
    },
  });
}

installMaterialCheckpointScheduler_ACU();
