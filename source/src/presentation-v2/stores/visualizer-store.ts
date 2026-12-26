import { defineStore } from 'pinia';
import { markRaw } from 'vue';
import { replaceVisualizerTemporaryRowIds } from '../../domain/assistants/visualizer-domain';
import { getUiBridge, readVisualizerSourceRevision } from '../../ui-bridge';

const TABLE_ORDER_FIELD = 'orderNo';

export type VisualizerMode = 'data' | 'config' | 'assistant' | 'global' | 'table-management';
export type VisualizerOpenSource = 'external-api' | 'v2-shell';
export type VisualizerSaveTarget = 'data' | 'template-chat' | 'template-global' | 'chat' | 'global';

export interface VisualizerSheetItem {
  key: string;
  name: string;
  rowCount: number;
  columnCount: number;
}

export interface VisualizerLockDraft {
  rows: number[];
  cols: number[];
  cells: string[];
  specialIndexLocked: boolean;
}

export interface VisualizerPendingDataOps {
  committed: boolean | Record<string, unknown> | null;
  insertedRows: Array<{ sheetKey: string; rowId: string }>;
  deletedRows: Array<{ sheetKey: string; rowId: string }>;
  updatedCells: Array<{ sheetKey: string; rowId: string; columnName: string; value: string }>;
}

export type VisualizerAssistantTurnState =
  | {
      id: string;
      type: 'user';
      userRequest: string;
      anchorSheetKey: string;
      createdAt: number;
      baselineFingerprint?: string;
    }
  | {
      id: string;
      type: 'round';
      round: number;
      maxRounds: number;
      roundData: unknown;
      anchorSheetKey: string;
      createdAt: number;
      baselineFingerprint?: string;
    }
  | {
      id: string;
      type: 'final';
      userRequest: string;
      result: unknown;
      anchorSheetKey: string;
      createdAt: number;
      baselineFingerprint?: string;
    }
  | {
      id: string;
      type: 'error';
      errorMessage: string;
      anchorSheetKey: string;
      createdAt: number;
      rawText?: string;
      baselineFingerprint?: string;
    };

interface VisualizerEntrySnapshot {
  source: VisualizerOpenSource;
  wasShellOpen: boolean;
  previousPageId: string | null;
}

interface VisualizerCloseResult {
  shouldCloseShell: boolean;
  previousPageId: string | null;
}

interface VisualizerState {
  isActive: boolean;
  mode: VisualizerMode;
  dirty: boolean;
  externalRevisionChanged: boolean;
  currentSheetKey: string | null;
  tempData: Record<string, any> | null;
  sheetOrder: string[];
  templateBaseData: Record<string, any> | null;
  templateBaseSheetOrder: string[];
  deletedSheetKeys: string[];
  pendingDataOps: VisualizerPendingDataOps | null;
  lockDirty: boolean;
  pendingLockChanges: any[];
  tableLockDrafts: Record<string, VisualizerLockDraft>;
  isLoading: boolean;
  loadError: string;
  isSaving: boolean;
  lastSavedTarget: VisualizerSaveTarget | null;
  lastLoadedAt: number;
  lastSavedAt: number;
  openTick: number;
  focusTick: number;
  externalRefreshTick: number;
  entrySnapshot: VisualizerEntrySnapshot | null;
  assistantUserRequest: string;
  assistantTableApiPreset: string;
  assistantIsRunning: boolean;
  assistantErrorMessage: string;
  assistantRounds: any[];
  assistantLatestResult: any | null;
  assistantTurns: VisualizerAssistantTurnState[];
  assistantRiskConfirmations: Record<string, boolean>;
  draftContextKey: string;
  draftContextInvalid: boolean;
  /** 最近一次载入实际读到的外部数据源 revision（空串＝尚未载入过）。 */
  loadedSourceRevision: string;
}

let tempRowCounter = 0;

function createTempRowId(): string {
  tempRowCounter += 1;
  return `temp_${Date.now()}_${tempRowCounter}`;
}

function createEmptyPendingDataOps(): VisualizerPendingDataOps {
  return {
    committed: false,
    insertedRows: [],
    deletedRows: [],
    updatedCells: [],
  };
}

function ensurePendingDataOps(state: VisualizerState): VisualizerPendingDataOps {
  if (!state.pendingDataOps) {
    state.pendingDataOps = createEmptyPendingDataOps();
  }
  return state.pendingDataOps;
}

function resetPendingDataOps(state: VisualizerState): void {
  state.pendingDataOps = createEmptyPendingDataOps();
}

function assertDataOpsEditable(state: VisualizerState): void {
  if (state.isSaving) {
    throw new Error('保存正在进行中，期间不能继续编辑。');
  }
  if (ensurePendingDataOps(state).committed) {
    throw new Error('数据已持久化但本地刷新尚未完成。请先重试保存完成恢复，期间不能继续编辑。');
  }
}

function recordRowInsert(state: VisualizerState, sheetKey: string, rowId: string): void {
  const ops = ensurePendingDataOps(state);
  ops.insertedRows.push({ sheetKey, rowId });
}

function recordRowDelete(state: VisualizerState, sheetKey: string, rowId: unknown): void {
  const ops = ensurePendingDataOps(state);
  const id = String(rowId ?? '');
  if (!id) return;
  ops.deletedRows.push({ sheetKey, rowId: id });
}

function recordCellUpdate(
  state: VisualizerState,
  sheetKey: string,
  rowId: unknown,
  columnName: unknown,
  value: string,
): void {
  const ops = ensurePendingDataOps(state);
  ops.updatedCells.push({
    sheetKey,
    rowId: String(rowId ?? ''),
    columnName: String(columnName ?? ''),
    value,
  });
}

function cloneData<T>(value: T): T {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

function normalizeSheetName(sheet: any, fallback: string): string {
  const name = String(sheet?.name || '').trim();
  return name || fallback;
}

function listSheetKeys(data: Record<string, any> | null): string[] {
  if (!data || typeof data !== 'object') return [];
  return Object.keys(data).filter(key => key.startsWith('sheet_'));
}

function buildSheetOrder(data: Record<string, any>, preferredOrder: string[] = []): string[] {
  const existing = listSheetKeys(data);
  const ordered: string[] = [];

  for (const key of preferredOrder) {
    if (existing.includes(key) && !ordered.includes(key)) ordered.push(key);
  }

  const missing = existing
    .filter(key => !ordered.includes(key))
    .sort((a, b) => {
      const ao = Number.isFinite(data?.[a]?.[TABLE_ORDER_FIELD])
        ? Math.trunc(data[a][TABLE_ORDER_FIELD])
        : Infinity;
      const bo = Number.isFinite(data?.[b]?.[TABLE_ORDER_FIELD])
        ? Math.trunc(data[b][TABLE_ORDER_FIELD])
        : Infinity;
      if (ao !== bo) return ao - bo;
      return normalizeSheetName(data[a], a).localeCompare(normalizeSheetName(data[b], b));
    });

  return [...ordered, ...missing];
}

function readFallbackCatalogFromWindow(): Record<string, any> | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as Record<string, unknown>;
  const api = win['AutoCardUpdaterAPI'];
  if (api && typeof api === 'object') {
    const exporter = (api as Record<string, unknown>)['exportTableAsJson'];
    if (typeof exporter === 'function') {
      try {
        const result = (exporter as () => unknown)();
        if (result && typeof result === 'object' && !Array.isArray(result)) {
          return cloneData(result as Record<string, any>);
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * 外部刷新合并窗口（毫秒）。
 */
const EXTERNAL_REFRESH_COALESCE_MS = 500;
let externalRefreshFlushTimer: ReturnType<typeof setTimeout> | undefined;
let externalRefreshPendingRevision = '';

function applyOrderNumbers(data: Record<string, any> | null, orderedKeys: string[]): void {
  if (!data) return;
  orderedKeys.forEach((key, index) => {
    if (data[key] && typeof data[key] === 'object') {
      data[key][TABLE_ORDER_FIELD] = index;
    }
  });
}

export const useVisualizerStore = defineStore('acu-v2-visualizer', {
  state: (): VisualizerState => ({
    isActive: false,
    mode: 'data',
    dirty: false,
    externalRevisionChanged: false,
    currentSheetKey: null,
    tempData: null,
    sheetOrder: [],
    templateBaseData: null,
    templateBaseSheetOrder: [],
    deletedSheetKeys: [],
    pendingDataOps: null,
    lockDirty: false,
    pendingLockChanges: [],
    tableLockDrafts: {},
    isLoading: false,
    loadError: '',
    isSaving: false,
    lastSavedTarget: null,
    lastLoadedAt: 0,
    lastSavedAt: 0,
    openTick: 0,
    focusTick: 0,
    externalRefreshTick: 0,
    entrySnapshot: null,
    assistantUserRequest: '',
    assistantTableApiPreset: '',
    assistantIsRunning: false,
    assistantErrorMessage: '',
    assistantRounds: [],
    assistantLatestResult: null,
    assistantTurns: [],
    assistantRiskConfirmations: {},
    draftContextKey: '',
    draftContextInvalid: false,
    loadedSourceRevision: '',
  }),
  getters: {
    sheetItems(state): VisualizerSheetItem[] {
      if (!state.tempData) return [];
      return state.sheetOrder
        .filter(key => !!state.tempData?.[key])
        .map(key => {
          const sheet = state.tempData?.[key] || {};
          const content = Array.isArray(sheet.content) ? sheet.content : [];
          const headers = Array.isArray(content[0]) ? content[0] : [];
          return {
            key,
            name: normalizeSheetName(sheet, key),
            rowCount: Math.max(0, content.length - 1),
            columnCount: Math.max(0, headers.length - 1),
          };
        });
    },
    currentSheet(state): any | null {
      if (!state.tempData || !state.currentSheetKey) return null;
      return state.tempData[state.currentSheetKey] || null;
    },
    hasSheets(state): boolean {
      return state.sheetOrder.some(key => !!state.tempData?.[key]);
    },
  },
  actions: {
    open(snapshot: VisualizerEntrySnapshot): void {
      if (this.isActive) {
        this.focusTick += 1;
        if (!this.dirty) this.externalRefreshTick += 1;
        return;
      }
      this.isActive = true;
      this.mode = 'data';
      this.externalRevisionChanged = false;
      this.entrySnapshot = snapshot;
      this.openTick += 1;
      this.focusTick += 1;
    },
    setMode(mode: VisualizerMode): void {
      this.mode = mode;
    },
    setDirty(dirty: boolean): void {
      this.dirty = dirty;
      if (!dirty) this.externalRevisionChanged = false;
    },
    setLoading(loading: boolean): void {
      this.isLoading = loading;
      if (loading) this.loadError = '';
    },
    setLoadError(message: string): void {
      this.loadError = String(message || '');
      this.isLoading = false;
    },
    setSaving(saving: boolean): void {
      this.isSaving = saving;
    },
    /** 从 vnext services.visualizer / services.table（或回退到 AutoCardUpdaterAPI）载入当前快照。 */
    loadFromRuntime(): boolean {
      const bridge = getUiBridge();
      const catalog = bridge
        ? (bridge.runtime.services.visualizer.getCatalog() ?? bridge.runtime.services.table.getCatalog())
        : readFallbackCatalogFromWindow();
      if (!catalog) return false;
      const revision = bridge ? readVisualizerSourceRevision() : '';
      this.loadSnapshot(catalog as unknown as Record<string, any>, [], '', revision);
      return true;
    },
    loadSnapshot(data: Record<string, any>, orderedKeys: string[] = [], contextKey = '', sourceRevision = ''): void {
      const nextData = cloneData(data || { mate: { type: 'chatSheets', version: 1 } });
      if (!nextData.mate || typeof nextData.mate !== 'object') {
        nextData.mate = { type: 'chatSheets', version: 1 };
      }
      const nextOrder = buildSheetOrder(nextData, orderedKeys);
      applyOrderNumbers(nextData, nextOrder);

      this.tempData = nextData;
      this.sheetOrder = nextOrder;
      this.templateBaseData = markRaw(cloneData(nextData));
      this.templateBaseSheetOrder = [...nextOrder];
      this.draftContextKey = String(contextKey || '');
      this.draftContextInvalid = false;
      this.loadedSourceRevision = String(sourceRevision || '');
      this.deletedSheetKeys = [];
      resetPendingDataOps(this);
      this.lockDirty = false;
      this.pendingLockChanges = [];
      this.tableLockDrafts = {};
      this.currentSheetKey = nextOrder.includes(this.currentSheetKey || '')
        ? this.currentSheetKey
        : nextOrder[0] || null;
      // Reload/external refresh must not yank the user out of the
      // table-management view; only fall back when there is no sheet at all
      // (or when leaving the global view, which requires a selected sheet).
      if (!this.currentSheetKey) {
        this.mode = 'global';
      } else if (this.mode === 'global') {
        this.mode = 'data';
      }
      this.dirty = false;
      this.externalRevisionChanged = false;
      this.loadError = '';
      this.isLoading = false;
      this.lastLoadedAt = Date.now();
      this.clearAssistantDraftState();
    },
    loadLockDrafts(drafts: Record<string, VisualizerLockDraft>): void {
      this.tableLockDrafts = cloneData(drafts || {});
      this.lockDirty = false;
    },
    clearAssistantDraftState(): void {
      this.assistantIsRunning = false;
      this.assistantErrorMessage = '';
      this.assistantRounds = [];
      this.assistantLatestResult = null;
      this.assistantTurns = [];
      this.assistantRiskConfirmations = {};
    },
    /** 删除单条 assistant turn，并清理它名下的风险确认键与悬空 latestResult。 */
    removeAssistantTurn(turnId: string): void {
      const target = String(turnId || '');
      if (!target) return;
      const removed = this.assistantTurns.find(turn => turn.id === target);
      if (!removed) return;
      this.assistantTurns = this.assistantTurns.filter(turn => turn.id !== target);
      this.pruneAssistantRiskConfirmations();
      this.syncAssistantLatestResult(removed);
    },
    /** 从指定 turn（含）起截断，用于「重新生成」丢弃后续历史。 */
    truncateAssistantTurnsFrom(turnId: string): void {
      const target = String(turnId || '');
      const index = this.assistantTurns.findIndex(turn => turn.id === target);
      if (index < 0) return;
      const dropped = this.assistantTurns.slice(index);
      this.assistantTurns = this.assistantTurns.slice(0, index);
      this.pruneAssistantRiskConfirmations();
      dropped.forEach(turn => this.syncAssistantLatestResult(turn));
    },
    /** 丢弃所有不再对应存活 turn 的风险确认键（复合键格式 `${turnId}:${index}`）。 */
    pruneAssistantRiskConfirmations(): void {
      const aliveIds = new Set(this.assistantTurns.map(turn => turn.id));
      const next: Record<string, boolean> = {};
      Object.keys(this.assistantRiskConfirmations || {}).forEach(key => {
        const turnId = key.slice(0, key.lastIndexOf(':'));
        if (turnId && aliveIds.has(turnId)) next[key] = Boolean(this.assistantRiskConfirmations[key]);
      });
      this.assistantRiskConfirmations = next;
    },
    /** 被删除的 turn 若正是 latestResult 的来源，则回退到最后一张存活 final turn。 */
    syncAssistantLatestResult(removedTurn: VisualizerAssistantTurnState): void {
      if (removedTurn.type !== 'final') return;
      if (this.assistantLatestResult !== (removedTurn as any).result) return;
      const lastFinal = [...this.assistantTurns].reverse().find(turn => turn.type === 'final') as any;
      this.assistantLatestResult = lastFinal?.result || null;
      this.assistantRounds = Array.isArray(lastFinal?.result?.rounds) ? [...lastFinal.result.rounds] : [];
    },
    clearExternalRefreshConflict(): void {
      this.externalRevisionChanged = false;
    },
    selectSheet(key: string): void {
      if (!this.tempData?.[key]) return;
      this.currentSheetKey = key;
      if (this.mode === 'global' || this.mode === 'table-management') this.mode = 'data';
    },
    selectTableManagement(): void {
      this.mode = 'table-management';
    },
    addSheet(key: string, sheet: Record<string, any>): void {
      assertDataOpsEditable(this);
      if (!this.tempData) this.tempData = { mate: { type: 'chatSheets', version: 1 } };
      const normalizedKey = String(key || '').trim();
      if (!normalizedKey || this.tempData[normalizedKey]) return;
      this.tempData[normalizedKey] = cloneData(sheet);
      this.sheetOrder = buildSheetOrder(this.tempData, [...this.sheetOrder, normalizedKey]);
      applyOrderNumbers(this.tempData, this.sheetOrder);
      this.currentSheetKey = normalizedKey;
      this.mode = 'data';
      this.setDirty(true);
    },
    deleteSheet(key: string): void {
      assertDataOpsEditable(this);
      if (!this.tempData?.[key]) return;
      delete this.tempData[key];
      if (!this.deletedSheetKeys.includes(key)) this.deletedSheetKeys.push(key);
      this.sheetOrder = this.sheetOrder.filter(item => item !== key);
      if (this.currentSheetKey === key) this.currentSheetKey = this.sheetOrder[0] || null;
      if (!this.currentSheetKey && this.mode !== 'table-management') this.mode = 'global';
      this.setDirty(true);
    },
    moveSheet(key: string, direction: 'up' | 'down'): void {
      assertDataOpsEditable(this);
      const index = this.sheetOrder.indexOf(key);
      if (index === -1) return;
      const nextIndex = direction === 'up' ? index - 1 : index + 1;
      if (nextIndex < 0 || nextIndex >= this.sheetOrder.length) return;
      const next = [...this.sheetOrder];
      const cur = next[index];
      const target = next[nextIndex];
      if (cur !== undefined && target !== undefined) {
        next[index] = target;
        next[nextIndex] = cur;
      }
      this.sheetOrder = next;
      applyOrderNumbers(this.tempData, this.sheetOrder);
      this.setDirty(true);
    },
    addRow(): void {
      const sheet = this.currentSheet;
      if (!sheet) return;
      assertDataOpsEditable(this);
      if (!Array.isArray(sheet.content)) sheet.content = [[null, '列1']];
      const headers = Array.isArray(sheet.content[0]) ? sheet.content[0] : [null, '列1'];
      sheet.content[0] = headers;
      const row = new Array(headers.length).fill('');
      row[0] = createTempRowId();
      sheet.content.push(row);
      if (this.currentSheetKey) recordRowInsert(this, this.currentSheetKey, String(row[0]));
      this.setDirty(true);
    },
    deleteRow(rowIndex: number): void {
      const sheet = this.currentSheet;
      if (!sheet || !Array.isArray(sheet.content)) return;
      assertDataOpsEditable(this);
      const target = Math.trunc(Number(rowIndex));
      if (target < 0 || target >= sheet.content.length - 1) return;
      const rowId = sheet.content[target + 1]?.[0];
      if (this.currentSheetKey) recordRowDelete(this, this.currentSheetKey, rowId);
      sheet.content.splice(target + 1, 1);
      this.shiftLockDraftAfterDelete(this.currentSheetKey, 'row', target);
      this.setDirty(true);
    },
    /**
     * 锁草稿按数据行/列下标记录，删行（删列）后必须同步平移；
     * 否则保存时下标被解析到另一条 row_id / 另一列，原本锁住的行失去保护。
     */
    shiftLockDraftAfterDelete(sheetKey: string | null | undefined, axis: 'row' | 'col', index: number): void {
      const key = String(sheetKey || '').trim();
      const lock = key ? this.tableLockDrafts[key] : undefined;
      if (!lock) return;
      const removed = Math.trunc(Number(index));
      const shift = (value: number): number | null => {
        if (value === removed) return null;
        return value > removed ? value - 1 : value;
      };
      const shiftList = (values: number[]): number[] => values
        .map(shift)
        .filter((value): value is number => value !== null);
      if (axis === 'row') lock.rows = shiftList(lock.rows);
      else lock.cols = shiftList(lock.cols);
      lock.cells = lock.cells.flatMap(cell => {
        const [rowText, colText] = String(cell).split(':');
        const row = Number(rowText);
        const col = Number(colText);
        const next = shift(axis === 'row' ? row : col);
        if (next === null) return [];
        return [axis === 'row' ? `${next}:${col}` : `${row}:${next}`];
      });
    },
    updateCell(rowIndex: number, columnIndex: number, value: string, targetSheetKey?: string | null): void {
      const sheetKey = targetSheetKey ?? this.currentSheetKey;
      const sheet = sheetKey && this.tempData ? this.tempData[sheetKey] : null;
      if (!sheet || !Array.isArray(sheet.content)) return;
      assertDataOpsEditable(this);
      const row = Math.trunc(Number(rowIndex));
      const col = Math.trunc(Number(columnIndex));
      if (row < 0 || col < 0) return;
      const contentRow = sheet.content[row + 1];
      if (!Array.isArray(contentRow)) return;
      const nextValue = String(value ?? '');
      const rowId = contentRow[0];
      const columnName = Array.isArray(sheet.content[0]) ? sheet.content[0][col + 1] : '';
      contentRow[col + 1] = nextValue;
      if (sheetKey) recordCellUpdate(this, sheetKey, rowId, columnName, nextValue);
      this.setDirty(true);
    },
    /**
     * Replaces every temporary `temp_...` row_id in the draft with a clean
     * sequential canonical id (AI-25), writes the canonical ids back into
     * `tempData`, and rewrites pending inserted-row records so they keep
     * pointing at the same rows. Returns the temp -> canonical mapping.
     * Save paths run this BEFORE persisting so a `temp_...` id can never
     * reach the catalog.
     */
    replaceTemporaryRowIds(): Record<string, string> {
      if (!this.tempData) return {};
      const mapping = replaceVisualizerTemporaryRowIds(this.tempData as Record<string, unknown>);
      if (Object.keys(mapping).length === 0) return mapping;
      const ops = this.pendingDataOps;
      if (ops) {
        for (const inserted of ops.insertedRows) {
          const canonical = mapping[String(inserted.rowId ?? '')];
          if (canonical) inserted.rowId = canonical;
        }
        for (const updated of ops.updatedCells) {
          const canonical = mapping[String(updated.rowId ?? '')];
          if (canonical) updated.rowId = canonical;
        }
      }
      return mapping;
    },
    markSaved(target: VisualizerSaveTarget): void {
      const cloned = cloneData(this.tempData);
      this.templateBaseData = cloned ? markRaw(cloned) : null;
      this.templateBaseSheetOrder = [...this.sheetOrder];
      this.deletedSheetKeys = [];
      resetPendingDataOps(this);
      this.lockDirty = false;
      this.pendingLockChanges = [];
      this.lastSavedTarget = target;
      this.lastSavedAt = Date.now();
      getUiBridge()?.runtime.services.visualizer.bumpRevision();
      this.loadedSourceRevision = readVisualizerSourceRevision();
      this.setDirty(false);
    },
    /**
     * 模板改动还没保存时先单独存了行数据：只把这几张表的行同步进基线、清掉数据增量，
     * 结构 / 表名 / 顺序 / 锁的改动原样留在草稿里，等模板保存。
     */
    markDataSavedKeepingTemplateDraft(sheetKeys: string[]): void {
      for (const sheetKey of sheetKeys) {
        const baseSheet = this.templateBaseData?.[sheetKey];
        const draftSheet = this.tempData?.[sheetKey];
        if (baseSheet && draftSheet) baseSheet.content = cloneData(draftSheet.content);
      }
      resetPendingDataOps(this);
      this.lastSavedTarget = 'data';
      this.lastSavedAt = Date.now();
      getUiBridge()?.runtime.services.visualizer.bumpRevision();
      this.setDirty(true);
    },
    recordGlobalTemplateSaved(): void {
      this.lastSavedTarget = 'template-global';
      this.lastSavedAt = Date.now();
    },
    markTemplateSavedWithPendingLocks(): void {
      const cloned = cloneData(this.tempData);
      this.templateBaseData = cloned ? markRaw(cloned) : null;
      this.templateBaseSheetOrder = [...this.sheetOrder];
      this.deletedSheetKeys = [];
      resetPendingDataOps(this);
      this.lastSavedTarget = 'template-chat';
      this.lastSavedAt = Date.now();
      this.lockDirty = true;
      getUiBridge()?.runtime.services.visualizer.bumpRevision();
      this.setDirty(true);
    },
    getLockDraft(sheetKey: string | null | undefined): VisualizerLockDraft {
      const key = String(sheetKey || '').trim();
      if (!key) return { rows: [], cols: [], cells: [], specialIndexLocked: true };
      if (!this.tableLockDrafts[key]) {
        this.tableLockDrafts[key] = { rows: [], cols: [], cells: [], specialIndexLocked: true };
      }
      return this.tableLockDrafts[key];
    },
    isRowLocked(sheetKey: string | null | undefined, rowIndex: number): boolean {
      return this.getLockDraft(sheetKey).rows.includes(Math.trunc(Number(rowIndex)));
    },
    isColumnLocked(sheetKey: string | null | undefined, columnIndex: number): boolean {
      return this.getLockDraft(sheetKey).cols.includes(Math.trunc(Number(columnIndex)));
    },
    isCellLocked(sheetKey: string | null | undefined, rowIndex: number, columnIndex: number): boolean {
      return this.getLockDraft(sheetKey).cells.includes(`${Math.trunc(Number(rowIndex))}:${Math.trunc(Number(columnIndex))}`);
    },
    isSpecialIndexLocked(sheetKey: string | null | undefined): boolean {
      return this.getLockDraft(sheetKey).specialIndexLocked !== false;
    },
    toggleRowLock(sheetKey: string | null | undefined, rowIndex: number): void {
      assertDataOpsEditable(this);
      const lock = this.getLockDraft(sheetKey);
      const value = Math.trunc(Number(rowIndex));
      if (!Number.isFinite(value)) return;
      lock.rows = lock.rows.includes(value)
        ? lock.rows.filter(item => item !== value)
        : [...lock.rows, value];
      this.lockDirty = true;
      this.setDirty(true);
    },
    toggleColumnLock(sheetKey: string | null | undefined, columnIndex: number): void {
      assertDataOpsEditable(this);
      const lock = this.getLockDraft(sheetKey);
      const value = Math.trunc(Number(columnIndex));
      if (!Number.isFinite(value)) return;
      lock.cols = lock.cols.includes(value)
        ? lock.cols.filter(item => item !== value)
        : [...lock.cols, value];
      this.lockDirty = true;
      this.setDirty(true);
    },
    toggleCellLock(sheetKey: string | null | undefined, rowIndex: number, columnIndex: number): void {
      assertDataOpsEditable(this);
      const lock = this.getLockDraft(sheetKey);
      const key = `${Math.trunc(Number(rowIndex))}:${Math.trunc(Number(columnIndex))}`;
      lock.cells = lock.cells.includes(key)
        ? lock.cells.filter(item => item !== key)
        : [...lock.cells, key];
      this.lockDirty = true;
      this.setDirty(true);
    },
    applyLockChangesToDraft(changes: any[]): void {
      if (!Array.isArray(changes)) return;
      assertDataOpsEditable(this);
      changes.forEach(change => {
        const sheetKey = String(change?.sheetKey || '').trim();
        if (!sheetKey) return;
        const lock = this.getLockDraft(sheetKey);
        const rows = new Set(lock.rows);
        const cols = new Set(lock.cols);
        const cells = new Set(lock.cells);
        (Array.isArray(change.rows) ? change.rows : []).forEach((item: any) => {
          const value = Math.trunc(Number(item?.rowIndex));
          if (!Number.isFinite(value)) return;
          if (item?.locked) rows.add(value);
          else rows.delete(value);
        });
        (Array.isArray(change.columns) ? change.columns : []).forEach((item: any) => {
          const value = Math.trunc(Number(item?.colIndex));
          if (!Number.isFinite(value)) return;
          if (item?.locked) cols.add(value);
          else cols.delete(value);
        });
        (Array.isArray(change.cells) ? change.cells : []).forEach((item: any) => {
          const row = Math.trunc(Number(item?.rowIndex));
          const col = Math.trunc(Number(item?.colIndex));
          if (!Number.isFinite(row) || !Number.isFinite(col)) return;
          const key = `${row}:${col}`;
          if (item?.locked) cells.add(key);
          else cells.delete(key);
        });
        lock.rows = Array.from(rows).sort((a, b) => a - b);
        lock.cols = Array.from(cols).sort((a, b) => a - b);
        lock.cells = Array.from(cells).sort();
        if (typeof change.specialIndexLocked === 'boolean') {
          lock.specialIndexLocked = change.specialIndexLocked;
        }
      });
      if (changes.length) this.lockDirty = true;
      if (changes.length) this.setDirty(true);
    },
    queueLockChanges(changes: any[]): void {
      if (!Array.isArray(changes) || changes.length === 0) return;
      assertDataOpsEditable(this);
      this.applyLockChangesToDraft(changes);
      this.pendingLockChanges = [
        ...this.pendingLockChanges,
        ...cloneData(changes),
      ];
      this.setDirty(true);
    },
    invalidateDraftContext(): void {
      if (this.draftContextKey) this.draftContextInvalid = true;
    },
    /**
     * 请求外部刷新。`sourceRevision` 由调用方从数据源现读（或使用 ui-bridge 的 readVisualizerSourceRevision）。
     */
    requestExternalRefresh(sourceRevision = ''): 'ignored' | 'refreshed' | 'conflicted' | 'unchanged' {
      if (!this.isActive) return 'ignored';
      if (this.dirty) {
        this.externalRevisionChanged = true;
        return 'conflicted';
      }
      const revision = String(sourceRevision || '');
      if (revision && revision === this.loadedSourceRevision) return 'unchanged';
      externalRefreshPendingRevision = revision;
      if (externalRefreshFlushTimer === undefined) {
        externalRefreshFlushTimer = setTimeout(() => {
          externalRefreshFlushTimer = undefined;
          this.flushPendingExternalRefresh();
        }, EXTERNAL_REFRESH_COALESCE_MS);
      }
      return 'refreshed';
    },
    /** 合并窗口末尾的统一结算：脏保护与 revision 复检都在这里做一次。 */
    flushPendingExternalRefresh(): void {
      const pendingRevision = externalRefreshPendingRevision;
      externalRefreshPendingRevision = '';
      if (!this.isActive) return;
      if (this.dirty) {
        this.externalRevisionChanged = true;
        return;
      }
      if (pendingRevision && pendingRevision === this.loadedSourceRevision) return;
      this.externalRevisionChanged = false;
      this.externalRefreshTick += 1;
    },
    /** 丢弃待结算的刷新请求（surface 关闭时调用，避免关闭后再跳一次重载）。 */
    clearPendingExternalRefresh(): void {
      if (externalRefreshFlushTimer !== undefined) {
        clearTimeout(externalRefreshFlushTimer);
        externalRefreshFlushTimer = undefined;
      }
      externalRefreshPendingRevision = '';
    },
    closeSurface(): VisualizerCloseResult {
      this.clearPendingExternalRefresh();
      const snapshot = this.entrySnapshot;
      this.isActive = false;
      this.mode = 'data';
      this.dirty = false;
      this.externalRevisionChanged = false;
      this.currentSheetKey = null;
      this.tempData = null;
      this.sheetOrder = [];
      this.templateBaseData = null;
      this.templateBaseSheetOrder = [];
      this.deletedSheetKeys = [];
      resetPendingDataOps(this);
      this.lockDirty = false;
      this.pendingLockChanges = [];
      this.tableLockDrafts = {};
      this.isLoading = false;
      this.loadError = '';
      this.isSaving = false;
      this.entrySnapshot = null;
      this.assistantUserRequest = '';
      this.assistantTableApiPreset = '';
      this.draftContextKey = '';
      this.draftContextInvalid = false;
      this.loadedSourceRevision = '';
      this.clearAssistantDraftState();
      return {
        shouldCloseShell: snapshot ? !snapshot.wasShellOpen : false,
        previousPageId: snapshot?.previousPageId ?? null,
      };
    },
  },
});
