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

export interface ContinuationMaterialCompletionView {
  state: string;
  modules: Record<string, string>;
}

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
  /** Always populated (possibly empty) so the materials tab never crashes on partial responses. */
  materialCompletion: ContinuationMaterialCompletionView;
  /** Always populated (possibly empty) so the materials tab never crashes on partial responses. */
  pendingFixes: Array<{ module: string; attempts: number; violations: Array<{ message: string }>; lastError: string; firstFailedAtIndex: number }>;
}

export interface ContinuationMaterialFieldSnapshotView {
  records: Record<string, Record<string, { present: boolean; missingFields?: string[]; [key: string]: unknown }>>;
}

export interface ContinuationMaterialDiagnosticCandidateView {
  index: number;
  valid: boolean;
  problems: string[];
}

export interface ContinuationMaterialDiagnosticsView {
  candidates: ContinuationMaterialDiagnosticCandidateView[];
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
    materialCompletion: { state: 'legacy_unknown', modules: {} },
    pendingFixes: [],
  };
}

interface ContinuationMaterialsDiagnosticsRaw {
  candidates?: unknown;
  adoptedIndex?: unknown;
  salvaged?: unknown;
  checkpointIndex?: unknown;
  foldedDeltaCount?: unknown;
  // Real domain shape (ContinuationMaterialsDiagnostics in m5-contracts):
  settledThroughIndex?: unknown;
  anchorFloorIndex?: unknown;
  lastAiFloorIndex?: unknown;
  floorCount?: unknown;
}

interface ContinuationDomainSnapshotExtras {
  getMaterialSnapshot?: (
    requiredModules?: readonly string[],
    chatId?: string | null,
  ) => {
    materials: readonly ContinuationMaterial[];
    materialCompletion?: { state: string; modules?: Record<string, string> };
    pendingFixes?: Array<{ module: string; attempts?: number; violations?: Array<{ message: string }>; lastError?: string; firstFailedAtIndex?: number }>;
    revisions?: Readonly<Record<string, number>>;
  };
  getMaterialsDiagnostics?: (chatId?: string | null) => ContinuationMaterialsDiagnosticsRaw | null | undefined;
  getMaterialDiagnostics?: (chatId?: string | null) => ContinuationMaterialsDiagnosticsRaw | null | undefined;
  getDiagnostics?: (chatId?: string | null) => ContinuationMaterialsDiagnosticsRaw | null | undefined;
  upsertMaterial?: (
    material: ContinuationMaterial & { expectedRevision?: number },
    chatId?: string | null,
  ) => void;
  saveUserMaterial?: (
    material: ContinuationMaterial,
    options?: { chatId?: string | null; expectedRevision?: number },
  ) => { ok: boolean; revision: number; error?: string };
}

function sanitizeWebRefUrl(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? text : '';
  } catch {
    return '';
  }
}

function readSnapshotFromVnext(
  revisions: Record<ContinuationMaterialModule_ACU, number>,
): ContinuationMaterialSnapshotView {
  const bridge = getUiBridge();
  const snapshot = createEmptySnapshot();
  snapshot.revisions = { ...revisions };
  if (!bridge) return snapshot;

  const cont = bridge.runtime.services.continuation as unknown as ContinuationDomainSnapshotExtras;
  let materials: readonly ContinuationMaterial[];
  if (typeof cont.getMaterialSnapshot === 'function') {
    const domainSnapshot = cont.getMaterialSnapshot([...CONTINUATION_MATERIAL_MODULES_ACU], getCurrentChatId() || null);
    materials = domainSnapshot.materials ?? [];
    if (domainSnapshot.materialCompletion) {
      snapshot.materialCompletion = {
        state: typeof domainSnapshot.materialCompletion.state === 'string' ? domainSnapshot.materialCompletion.state : 'legacy_unknown',
        modules: { ...(domainSnapshot.materialCompletion.modules ?? {}) },
      };
    }
    snapshot.pendingFixes = (domainSnapshot.pendingFixes ?? []).map(item => ({
      module: String(item.module ?? ''),
      attempts: typeof item.attempts === 'number' ? item.attempts : 0,
      violations: (item.violations ?? []).map(v => ({ message: String(v.message ?? '') })),
      lastError: typeof item.lastError === 'string' ? item.lastError : '',
      firstFailedAtIndex: typeof item.firstFailedAtIndex === 'number' ? item.firstFailedAtIndex : 0,
    })).filter(item => item.module);
    if (domainSnapshot.revisions) {
      for (const mod of CONTINUATION_MATERIAL_MODULES_ACU) {
        const value = domainSnapshot.revisions[mod];
        if (typeof value === 'number' && Number.isFinite(value)) snapshot.revisions[mod] = value;
      }
    }
  } else {
    materials = bridge.runtime.services.continuation.listMaterials();
  }

  // Structured `module:<mod>` records win over legacy plain-text repair cards;
  // never mix card objects into a structured module array (P1-7).
  const structuredSeen = new Set<ContinuationMaterialModule_ACU>();
  const ordered = [...materials].sort((a, b) => {
    const aRank = a.id === `module:${a.moduleKey}` ? 0 : 1;
    const bRank = b.id === `module:${b.moduleKey}` ? 0 : 1;
    return aRank - bRank;
  });
  for (const item of ordered) {
    const mod = item.moduleKey as ContinuationMaterialModule_ACU;
    if (!CONTINUATION_MATERIAL_MODULES_ACU.includes(mod)) continue;
    try {
      const parsed: unknown = JSON.parse(item.content);
      if (Array.isArray(parsed)) {
        if (structuredSeen.has(mod)) continue;
        structuredSeen.add(mod);
        snapshot[mod] = parsed
          .filter((record): record is Record<string, unknown> => isPlainRecord(record))
          .map(record => (mod === 'webRefs' ? { ...record, url: sanitizeWebRefUrl(record['url']) } : record));
        continue;
      }
    } catch {
      // Fall through to plain-text handling below.
    }
    if (structuredSeen.has(mod) || snapshot[mod].length > 0) continue;
    snapshot[mod].push({
      id: item.id,
      title: item.title,
      content: item.content,
      updatedAt: item.updatedAt,
    });
  }
  return snapshot;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Derives per-record field presence from the actual snapshot records (never a fake empty shell). */
function buildFieldSnapshot(
  snapshot: ContinuationMaterialSnapshotView,
): ContinuationMaterialFieldSnapshotView {
  const records: ContinuationMaterialFieldSnapshotView['records'] = {};
  for (const mod of CONTINUATION_MATERIAL_MODULES_ACU) {
    const bucket: Record<string, { present: boolean; missingFields?: string[]; [key: string]: unknown }> = {};
    for (const record of snapshot[mod]) {
      const id = typeof record['id'] === 'string' && record['id'] ? record['id'] : `${mod}:${Object.keys(bucket).length}`;
      const fieldNames = Object.keys(record).filter(key => key !== 'id');
      const isRawCard = fieldNames.length <= 3 && 'content' in record && 'title' in record;
      const fields: Record<string, { revision: number }> = {};
      for (const name of fieldNames) fields[name] = { revision: snapshot.revisions[mod] };
      bucket[id] = {
        id,
        status: isRawCard ? 'partial' : 'complete',
        fields,
        present: fieldNames.length > 0,
        missingFields: isRawCard ? ['结构化字段'] : [],
        updatedAt: typeof record['updatedAt'] === 'number' ? record['updatedAt'] : 0,
      };
    }
    if (Object.keys(bucket).length > 0) records[mod] = bucket;
  }
  return { records };
}

function emptyDiagnostics(): ContinuationMaterialDiagnosticsView {
  return {
    candidates: [],
    adoptedIndex: null,
    salvaged: false,
    checkpointIndex: null,
    foldedDeltaCount: 0,
  };
}

function normalizeDiagnosticsRaw(raw: ContinuationMaterialsDiagnosticsRaw): ContinuationMaterialDiagnosticsView {
  const candidates: ContinuationMaterialDiagnosticCandidateView[] = [];
  if (Array.isArray(raw.candidates)) {
    for (const item of raw.candidates) {
      if (typeof item === 'number' && Number.isFinite(item)) {
        candidates.push({ index: Math.trunc(item), valid: true, problems: [] });
      } else if (isPlainRecord(item)) {
        const indexRaw = Number(item['index']);
        if (!Number.isFinite(indexRaw)) continue;
        const problemsRaw = item['problems'];
        candidates.push({
          index: Math.trunc(indexRaw),
          valid: item['valid'] !== false,
          problems: Array.isArray(problemsRaw)
            ? problemsRaw.map(problem => String(problem ?? '')).filter(Boolean)
            : [],
        });
      }
    }
  }
  const adoptedRaw = Number(raw.adoptedIndex);
  const checkpointRaw = Number(raw.checkpointIndex);
  const foldedRaw = Number(raw.foldedDeltaCount);
  // Domain diagnostics carry floor anchors instead of candidate lists:
  // adopt anchorFloorIndex (falling back to the settled waterline) as the
  // adopted/checkpoint floor so the panel shows the real source floor.
  const anchorRaw = Number(raw.anchorFloorIndex);
  const settledRaw = Number(raw.settledThroughIndex);
  const domainAnchor = Number.isFinite(anchorRaw) && anchorRaw >= 0
    ? Math.trunc(anchorRaw)
    : (Number.isFinite(settledRaw) && settledRaw >= 0 ? Math.trunc(settledRaw) : null);
  const adoptedIndex = raw.adoptedIndex === null || raw.adoptedIndex === undefined || !Number.isFinite(adoptedRaw)
    ? domainAnchor
    : Math.trunc(adoptedRaw);
  if (adoptedIndex !== null && candidates.length === 0) {
    candidates.push({ index: adoptedIndex, valid: true, problems: [] });
  }
  return {
    candidates,
    adoptedIndex,
    salvaged: raw.salvaged === true,
    checkpointIndex: raw.checkpointIndex === null || raw.checkpointIndex === undefined || !Number.isFinite(checkpointRaw)
      ? adoptedIndex
      : Math.trunc(checkpointRaw),
    foldedDeltaCount: Number.isFinite(foldedRaw) && foldedRaw > 0 ? Math.trunc(foldedRaw) : 0,
  };
}

function hasAnySnapshotRecord(snapshot: ContinuationMaterialSnapshotView): boolean {
  return CONTINUATION_MATERIAL_MODULES_ACU.some(module => snapshot[module].length > 0);
}

/**
 * Floor-anchored diagnostics fallback: scan host floors for a continuation
 * materials payload (vnext persists at chat[0].extra.udb_v3_continuation;
 * master-style floors carry material/snapshot keys in extra). Returns null
 * when the host chat is unavailable or carries no anchor at all.
 */
function scanHostChatDiagnostics(
  snapshot: ContinuationMaterialSnapshotView,
): ContinuationMaterialDiagnosticsView | null {
  const bridge = getUiBridge();
  const host = bridge?.runtime.services.host as unknown as {
    getChat?: () => unknown;
  } | undefined;
  let chat: unknown;
  try {
    chat = host?.getChat?.();
  } catch {
    return null;
  }
  if (!Array.isArray(chat) || chat.length === 0) {
    // No host floors to inspect: the vnext domain anchors materials on the
    // first floor, so existing records still prove an anchor exists.
    if (hasAnySnapshotRecord(snapshot)) {
      return {
        candidates: [{ index: 0, valid: true, problems: [] }],
        adoptedIndex: 0,
        salvaged: false,
        checkpointIndex: 0,
        foldedDeltaCount: 0,
      };
    }
    return null;
  }
  const candidates: ContinuationMaterialDiagnosticCandidateView[] = [];
  chat.forEach((message, index) => {
    if (!isPlainRecord(message)) return;
    const extra = isPlainRecord(message['extra']) ? message['extra'] : {};
    const payload = extra['udb_v3_continuation'];
    const payloadMaterials = isPlainRecord(payload) && Array.isArray(payload['materials'])
      ? payload['materials']
      : null;
    const hasMaterialKey = Object.keys(extra).some(key =>
      /material|snapshot|qrf_continuation/i.test(key) && extra[key] !== undefined && extra[key] !== null);
    if ((payloadMaterials && payloadMaterials.length > 0) || hasMaterialKey) {
      candidates.push({ index, valid: true, problems: [] });
    }
  });
  if (candidates.length === 0) {
    if (!hasAnySnapshotRecord(snapshot)) return null;
    // Materials exist in the domain store but no floor anchor is visible in
    // this chat snapshot (e.g. restored in-memory); floor 0 is where the
    // vnext domain persists them. Prefer this over falsely claiming none.
    return {
      candidates: [{ index: 0, valid: true, problems: [] }],
      adoptedIndex: 0,
      salvaged: false,
      checkpointIndex: 0,
      foldedDeltaCount: 0,
    };
  }
  const adoptedIndex = candidates[candidates.length - 1]!.index;
  return {
    candidates,
    adoptedIndex,
    salvaged: false,
    checkpointIndex: candidates[0]!.index,
    foldedDeltaCount: 0,
  };
}

function readDiagnosticsFromDomain(
  snapshot: ContinuationMaterialSnapshotView,
): ContinuationMaterialDiagnosticsView {
  const bridge = getUiBridge();
  if (bridge) {
    const cont = bridge.runtime.services.continuation as unknown as ContinuationDomainSnapshotExtras;
    const chatId = getCurrentChatId() || null;
    const readers = [cont.getMaterialsDiagnostics, cont.getMaterialDiagnostics, cont.getDiagnostics];
    for (const reader of readers) {
      if (typeof reader !== 'function') continue;
      try {
        const raw = reader(chatId);
        if (raw) return normalizeDiagnosticsRaw(raw);
      } catch {
        // Older domain diagnostics throwing must not break material loading.
      }
    }
  }
  return scanHostChatDiagnostics(snapshot) ?? emptyDiagnostics();
}

function readDomainModuleRevision(
  module: ContinuationMaterialModule_ACU,
): number | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  const cont = bridge.runtime.services.continuation as unknown as ContinuationDomainSnapshotExtras;
  if (typeof cont.getMaterialSnapshot !== 'function') return null;
  try {
    const domainSnapshot = cont.getMaterialSnapshot([...CONTINUATION_MATERIAL_MODULES_ACU], getCurrentChatId() || null);
    const value = domainSnapshot.revisions?.[module];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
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
      // Adopt domain revisions (P2-11): the composable never invents its own counter.
      for (const mod of CONTINUATION_MATERIAL_MODULES_ACU) {
        revisionCounters[mod] = current.revisions[mod];
      }
      loadedChatIdentity = identity;
      snapshot.value = current;
      fieldSnapshot.value = buildFieldSnapshot(current);
      diagnostics.value = readDiagnosticsFromDomain(current);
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
    if (module === 'userRequirements') {
      if (!parsed.every(item => typeof item === 'string')) {
        state.error = '用户要求必须是 JSON 字符串数组';
        return false;
      }
    } else if (!parsed.every(item => isPlainRecord(item))) {
      state.error = `${CONTINUATION_MATERIAL_MODULE_LABELS_ACU[module]} 的每条记录必须是对象`;
      return false;
    }

    const bridge = getUiBridge();
    if (!bridge) {
      state.error = '运行时未绑定，无法保存资料。';
      return false;
    }

    // Optimistic concurrency: the draft was based on the loaded revision.
    // If the domain revision moved meanwhile (e.g. an agent settlement wrote
    // the same module), refuse to overwrite it with a stale draft.
    const expectedRevision = snapshot.value?.revisions[module] ?? revisionCounters[module];
    const freshRevision = readDomainModuleRevision(module);
    if (freshRevision !== null && freshRevision !== expectedRevision) {
      state.error = `保存被拒绝：资料修订冲突——${CONTINUATION_MATERIAL_MODULE_LABELS_ACU[module]}已在编辑期间被更新（修订号 ${expectedRevision} → ${freshRevision}）。当前草稿已保留，请刷新资料后基于最新内容重新编辑。`;
      return false;
    }

    state.saving = true;
    try {
      const material: ContinuationMaterial & { expectedRevision: number } = {
        id: `module:${module}`,
        moduleKey: module,
        title: CONTINUATION_MATERIAL_MODULE_LABELS_ACU[module],
        content: JSON.stringify(parsed, null, 2),
        updatedAt: Date.now(),
        expectedRevision,
      };
      const cont = bridge.runtime.services.continuation as unknown as ContinuationDomainSnapshotExtras;
      if (typeof cont.saveUserMaterial === 'function') {
        // Real domain user-save: schema validation + expectedRevision guard.
        const savedResult = cont.saveUserMaterial(material, {
          chatId: getCurrentChatId() || null,
          expectedRevision,
        });
        if (!savedResult.ok) {
          state.error = savedResult.error
            ? `保存被拒绝：${savedResult.error}`
            : '保存被拒绝：资料修订冲突。当前草稿已保留，请刷新资料后基于最新内容重新编辑。';
          return false;
        }
      } else if (typeof cont.upsertMaterial === 'function') {
        cont.upsertMaterial(material);
      } else {
        bridge.runtime.services.continuation.upsertMaterial(material);
      }
      if (getCurrentChatId() !== loadedChatIdentity) {
        state.error = '聊天已在保存期间切换，旧资料结果未更新当前页面。';
        return false;
      }
      revisionCounters[module] += 1;
      const saved = readSnapshotFromVnext(revisionCounters);
      revisionCounters[module] = saved.revisions[module];
      snapshot.value = saved;
      fieldSnapshot.value = buildFieldSnapshot(saved);
      diagnostics.value = readDiagnosticsFromDomain(saved);
      resetModule(module, saved);
      toast.success(`${CONTINUATION_MATERIAL_MODULE_LABELS_ACU[module]}已保存，修订号已推进。`);
      return true;
    } catch (caught) {
      const message = errorMessage_ACU(caught);
      state.error = /revision|stale|conflict|expected/i.test(message)
        ? `保存被拒绝：资料修订冲突（${message}）。当前草稿已保留，请刷新资料后基于最新内容重新编辑。`
        : message;
      return false;
    } finally {
      state.saving = false;
    }
  }

  return { snapshot, loadError, diagnostics, fieldSnapshot, modules, reload, save, discard, updateDraft };
}
