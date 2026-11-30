import { reactive, ref } from 'vue';
import { currentChatFileIdentifier_ACU } from '../../service/runtime/state-manager';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import {
  readAgentModuleFieldSnapshot_ACU,
  readAgentModuleSnapshot_ACU,
  readAgentModuleSnapshotDiagnostics_ACU,
  replaceAgentModuleSnapshotByUser_ACU,
  type AgentModuleSnapshotReadDiagnostics_ACU,
} from '../../service/continuation/agent/agent-module-store';
import { ContinuationValidationError_ACU } from '../../service/continuation/model';
import type { AgentModuleFieldSnapshot_ACU, AgentModuleSnapshot_ACU } from '../../service/continuation/agent/agent-model';
import { useToastStore } from '../stores/toast-store';

import {
  CONTINUATION_MATERIAL_MODULE_LABELS_ACU,
  CONTINUATION_MATERIAL_MODULES_ACU,
  type ContinuationMaterialModule_ACU,
} from '../continuation/material-module-labels';

export { CONTINUATION_MATERIAL_MODULE_LABELS_ACU, CONTINUATION_MATERIAL_MODULES_ACU };
export type { ContinuationMaterialModule_ACU };


interface ModuleDraftState_ACU {
  draft: string;
  dirty: boolean;
  error: string;
  saving: boolean;
}

function errorMessage_ACU(error: unknown): string {
  if (error instanceof ContinuationValidationError_ACU) return error.error.message;
  return error instanceof Error ? error.message : '资料操作失败';
}

function moduleDraftText_ACU(snapshot: AgentModuleSnapshot_ACU, module: ContinuationMaterialModule_ACU): string {
  return JSON.stringify(snapshot[module], null, 2);
}

function emptyModuleState_ACU(): ModuleDraftState_ACU {
  return { draft: '', dirty: false, error: '', saving: false };
}

export function useContinuationMaterials() {
  const toast = useToastStore();
  const snapshot = ref<AgentModuleSnapshot_ACU | null>(null);
  const loadError = ref('');
  const fieldSnapshot = ref<AgentModuleFieldSnapshot_ACU>({ records: {} });
  const diagnostics = ref<AgentModuleSnapshotReadDiagnostics_ACU>({ candidates: [], adoptedIndex: null, salvaged: false, checkpointIndex: null, foldedDeltaCount: 0 });
  let loadedChat: any[] | null = null;
  let loadedChatIdentity = '';

  const modules = reactive<Record<ContinuationMaterialModule_ACU, ModuleDraftState_ACU>>({
    hooks: emptyModuleState_ACU(),
    infoGap: emptyModuleState_ACU(),
    constraints: emptyModuleState_ACU(),
    storyArc: emptyModuleState_ACU(),
    chronology: emptyModuleState_ACU(),
    webRefs: emptyModuleState_ACU(),
    userRequirements: emptyModuleState_ACU(),
  });

  function resetModule(module: ContinuationMaterialModule_ACU, current: AgentModuleSnapshot_ACU): void {
    modules[module] = { draft: moduleDraftText_ACU(current, module), dirty: false, error: '', saving: false };
  }

  function reload(): void {
    const chat = getChatArray_ACU();
    const identity = String(currentChatFileIdentifier_ACU || '');
    try {
      const current = readAgentModuleSnapshot_ACU(chat);
      loadedChat = chat;
      loadedChatIdentity = identity;
      snapshot.value = current;
      fieldSnapshot.value = readAgentModuleFieldSnapshot_ACU(chat);
      diagnostics.value = readAgentModuleSnapshotDiagnostics_ACU();
      for (const module of CONTINUATION_MATERIAL_MODULES_ACU) resetModule(module, current);
      loadError.value = '';
    } catch (caught) {
      loadedChat = null;
      loadedChatIdentity = '';
      snapshot.value = null;
      fieldSnapshot.value = { records: {} };
      for (const module of CONTINUATION_MATERIAL_MODULES_ACU) modules[module] = emptyModuleState_ACU();
      loadError.value = errorMessage_ACU(caught);
    }
  }

  function updateDraft(module: ContinuationMaterialModule_ACU, value: string): void {
    modules[module].draft = value;
    modules[module].dirty = true;
  }

  function discard(module: ContinuationMaterialModule_ACU): void {
    if (snapshot.value) resetModule(module, snapshot.value);
    else modules[module] = emptyModuleState_ACU();
  }

  async function save(module: ContinuationMaterialModule_ACU): Promise<boolean> {
    const state = modules[module];
    if (state.saving) return false;
    const currentIdentity = String(currentChatFileIdentifier_ACU || '');
    const currentChat = getChatArray_ACU();
    if (!loadedChat || loadedChatIdentity !== currentIdentity || loadedChat !== currentChat) {
      state.error = '聊天已切换，资料草稿已失效；请重新载入当前聊天。';
      return false;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(state.draft);
    } catch (caught) {
      state.error = caught instanceof Error ? `资料 JSON 无法解析：${caught.message}` : '资料 JSON 无法解析';
      return false;
    }
    if (!Array.isArray(parsed)) {
      state.error = `${CONTINUATION_MATERIAL_MODULE_LABELS_ACU[module]} 必须是 JSON 数组`;
      return false;
    }
    state.saving = true;
    try {
      const loadedRevision = (snapshot.value?.revisions as Record<string, number> | undefined)?.[module];
      const saved = await replaceAgentModuleSnapshotByUser_ACU(
        { [module]: parsed },
        loadedChat,
        typeof loadedRevision === 'number' ? { expectedRevisions: { [module]: loadedRevision } } : {},
      );
      if (String(currentChatFileIdentifier_ACU || '') !== loadedChatIdentity || getChatArray_ACU() !== loadedChat) {
        state.error = '聊天已在保存期间切换，旧资料结果未更新当前页面。';
        return false;
      }
      snapshot.value = saved;
      resetModule(module, saved);
      toast.success(`${CONTINUATION_MATERIAL_MODULE_LABELS_ACU[module]}已保存，修订号已推进。`);
      return true;
    } catch (caught) {
      state.error = errorMessage_ACU(caught);
      return false;
    } finally {
      state.saving = false;
    }
  }

  return { snapshot, loadError, diagnostics, fieldSnapshot, modules, reload, save, discard, updateDraft };
}
