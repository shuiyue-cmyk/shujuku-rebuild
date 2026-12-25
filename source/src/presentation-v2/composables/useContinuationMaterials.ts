/**
 * useContinuationMaterials — 本地资料快照的阅览与分模块编辑。
 *
 * Backed by `src/` (`services.continuation`). Zero legacy imports.
 * Safe when `getUiBridge() === null`.
 */
import { reactive, ref } from 'vue';
import type { ContinuationMaterial } from '../../domain/m5-contracts';
import { getCurrentChatId, getUiBridge } from '../../ui-bridge/runtime-context';
import {
  CONTINUATION_MATERIAL_MODULE_LABELS_ACU,
  CONTINUATION_MATERIAL_MODULES_ACU,
  type ContinuationMaterialModule_ACU,
} from '../continuation/material-module-labels';
import { useToastStore } from '../stores/toast-store';

export { CONTINUATION_MATERIAL_MODULE_LABELS_ACU, CONTINUATION_MATERIAL_MODULES_ACU };
export type { ContinuationMaterialModule_ACU };

export interface ContinuationMaterialSnapshotView {
  schemaVersion: number;
  settledThroughIndex: number;
  hooks: Record<string, unknown>[];
  infoGap: Record<string, unknown>[];
  constraints: Record<string, unknown>[];
  storyArc: Record<string, unknown>[];
  chronology: Record<string, unknown>[];
  webRefs: Record<string, unknown>[];
  userRequirements: Record<string, unknown>[];
  revisions: Record<ContinuationMaterialModule_ACU, number>;
  pendingFixes?: unknown[];
}

export interface ContinuationMaterialFieldSnapshotView {
  records: Record<string, Record<string, { present: boolean; missingFields?: string[]; [key: string]: unknown }>>;
}

export interface ContinuationMaterialDiagnosticsView {
  candidates: number[];
  adoptedIndex: number | null;
  salvaged: boolean;
  checkpointIndex: number | null;
  foldedDeltaCount: number;
}

interface ModuleDraftState_ACU {
  draft: string;
  dirty: boolean;
  error: string;
  saving: boolean;
}

function errorMessage_ACU(error: unknown): string {
  return error instanceof Error ? error.message : '资料操作失败';
}

function emptyModuleState_ACU(): ModuleDraftState_ACU {
  return { draft: '', dirty: false, error: '', saving: false };
}

function createEmptyRevisions(): Record<ContinuationMaterialModule_ACU, number> {
  return {
    hooks: 0,
    infoGap: 0,
    constraints: 0,
    storyArc: 0,
    chronology: 0,
    webRefs: 0,
    userRequirements: 0,
  };
}

function createEmptySnapshot(): ContinuationMaterialSnapshotView {
  return {
    schemaVersion: 2,
    settledThroughIndex: -1,
    hooks: [],
    infoGap: [],
    constraints: [],
    storyArc: [],
    chronology: [],
    webRefs: [],
    userRequirements: [],
    revisions: createEmptyRevisions(),
  };
}

function readSnapshotFromVnext(
  revisions: Record<ContinuationMaterialModule_ACU, number>,
): ContinuationMaterialSnapshotView {
  const bridge = getUiBridge();
  const snapshot = createEmptySnapshot();
  snapshot.revisions = { ...revisions };
  if (!bridge) return snapshot;

  const materials: readonly ContinuationMaterial[] = bridge.runtime.services.continuation.listMaterials();
  for (const item of materials) {
    const mod = item.moduleKey as ContinuationMaterialModule_ACU;
    if (!CONTINUATION_MATERIAL_MODULES_ACU.includes(mod)) continue;
    try {
      const parsed: unknown = JSON.parse(item.content);
      if (Array.isArray(parsed)) {
        snapshot[mod] = parsed as Record<string, unknown>[];
        continue;
      }
    } catch {
      // Fallback: expose raw content as single card record.
    }
    snapshot[mod].push({
      id: item.id,
      title: item.title,
      content: item.content,
      updatedAt: item.updatedAt,
    });
  }
  return snapshot;
}

function moduleDraftText_ACU(
  snapshot: ContinuationMaterialSnapshotView,
  module: ContinuationMaterialModule_ACU,
): string {
  return JSON.stringify(snapshot[module], null, 2);
}

export function useContinuationMaterials() {
  const toast = useToastStore();
  const snapshot = ref<ContinuationMaterialSnapshotView | null>(null);
  const loadError = ref('');
  const fieldSnapshot = ref<ContinuationMaterialFieldSnapshotView>({ records: {} });
  const diagnostics = ref<ContinuationMaterialDiagnosticsView>({
    candidates: [],
    adoptedIndex: null,
    salvaged: false,
    checkpointIndex: null,
    foldedDeltaCount: 0,
  });
  let loadedChatIdentity = '';
  const revisionCounters = createEmptyRevisions();

  const modules = reactive<Record<ContinuationMaterialModule_ACU, ModuleDraftState_ACU>>({
    hooks: emptyModuleState_ACU(),
    infoGap: emptyModuleState_ACU(),
    constraints: emptyModuleState_ACU(),
    storyArc: emptyModuleState_ACU(),
    chronology: emptyModuleState_ACU(),
    webRefs: emptyModuleState_ACU(),
    userRequirements: emptyModuleState_ACU(),
  });

  function resetModule(module: ContinuationMaterialModule_ACU, current: ContinuationMaterialSnapshotView): void {
    modules[module] = { draft: moduleDraftText_ACU(current, module), dirty: false, error: '', saving: false };
  }

  function reload(): void {
    const identity = getCurrentChatId();
    try {
      const current = readSnapshotFromVnext(revisionCounters);
      loadedChatIdentity = identity;
      snapshot.value = current;
      fieldSnapshot.value = { records: {} };
      diagnostics.value = {
        candidates: [],
        adoptedIndex: null,
        salvaged: false,
        checkpointIndex: null,
        foldedDeltaCount: 0,
      };
      for (const module of CONTINUATION_MATERIAL_MODULES_ACU) {
        resetModule(module, current);
      }
      loadError.value = '';
    } catch (caught) {
      loadedChatIdentity = '';
      snapshot.value = null;
      fieldSnapshot.value = { records: {} };
      for (const module of CONTINUATION_MATERIAL_MODULES_ACU) {
        modules[module] = emptyModuleState_ACU();
      }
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
    const currentIdentity = getCurrentChatId();
    if (loadedChatIdentity !== currentIdentity) {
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

    const bridge = getUiBridge();
    if (!bridge) {
      state.error = '运行时未绑定，无法保存资料。';
      return false;
    }

    state.saving = true;
    try {
      const material: ContinuationMaterial = {
        id: `module:${module}`,
        moduleKey: module,
        title: CONTINUATION_MATERIAL_MODULE_LABELS_ACU[module],
        content: JSON.stringify(parsed, null, 2),
        updatedAt: Date.now(),
      };
      bridge.runtime.services.continuation.upsertMaterial(material);
      if (getCurrentChatId() !== loadedChatIdentity) {
        state.error = '聊天已在保存期间切换，旧资料结果未更新当前页面。';
        return false;
      }
      revisionCounters[module] += 1;
      const saved = readSnapshotFromVnext(revisionCounters);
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
