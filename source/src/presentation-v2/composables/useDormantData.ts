/**
 * useDormantData — Dormant table/column inspection and wake orchestration.
 *
 * Dormant tables are derived from this chat's own `udb_v3` frame history:
 * a sheet that appears in earlier frames (snapshot or delta-added) but is
 * absent from the current catalog was dropped by a template switch or a
 * deletion and its data still lives in the older frames. The restore
 * snapshot starts from the latest full sheet known from a snapshot/added
 * frame and then replays every later per-sheet delta (`upsertRows`,
 * `deleteRowIds`, `rowOrder`, `metaPatch`) onto it (master
 * `dormant-data-service` parity), so waking a dormant table recovers its
 * LATEST rows instead of a snapshot up to a dozen deltas behind. Sheets
 * only ever seen as row deltas (no full sheet to replay onto) cannot be
 * faithfully restored and are reported as integrity issues instead of
 * being silently skipped.
 * Dormant columns come from `hiddenPhysicalColumns` on live sheets.
 */
import { computed, ref } from 'vue';
import {
  buildStableSheetKeyCandidate,
  canonicalizeDisplayName,
} from '../../core/sheet-identity';
import { deepCloneSheet, getSortedSheets, isSheetKey, type TableCatalog, type TableSheet } from '../../core/table-model';
import {
  applyDeltaToCatalog,
  decodeCatalogCompact,
  UDB_V3_MESSAGE_FIELD,
  type UdbV3CompactSheet,
  type UdbV3SheetDelta,
  type UdbV3SlotFrame,
} from '../../infra/persistence';
import { UdbChatMetaStore } from '../../infra/persistence/chat-meta-store';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { getSheetColumnProjection } from '../../ui-bridge/v3-facades';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import {
  CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU,
  captureChatActionScope_ACU,
  isChatActionScopeCurrent_ACU,
} from './chat-action-scope';

export interface DormantTableEntry_ACU {
  sheetKey: string;
  name: string;
  rowCount: number;
  columnCount: number;
  hiddenAt?: number;
  hiddenAtMessageIndex?: number;
  hiddenAtTime?: number;
  sourcePresetName?: string;
  canWake: boolean;
  wakeBlockedReason?: string;
}

export interface DormantColumnEntry_ACU {
  sheetKey: string;
  sheetName: string;
  hiddenName: string;
  header: string;
}

export interface DormantIntegrityIssue_ACU {
  sheetKey: string;
  name?: string;
  kind: string;
  message: string;
}

interface DormantHistoryRecord {
  sheetKey: string;
  lastFullSheet: TableSheet | null;
  lastSeenMessageIndex: number;
  lastSeenAtTime?: number;
  droppedAtMessageIndex?: number;
  droppedAtTime?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function minimalCatalogMate(): TableCatalog['mate'] {
  return {
    type: 'chatSheets',
    version: 1,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: {
      readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
    },
  };
}

function decodeStandaloneSheet(compact: UdbV3CompactSheet): TableSheet | null {
  try {
    const catalog = decodeCatalogCompact({
      mate: minimalCatalogMate(),
      sheets: [compact],
    });
    const sheet = catalog[compact.sheetKey];
    return sheet && typeof sheet === 'object' && 'content' in sheet ? (sheet as TableSheet) : null;
  } catch {
    return null;
  }
}

function readSlotFrame(message: unknown, isolationKey: string): UdbV3SlotFrame | null {
  if (!isPlainRecord(message)) return null;
  const envelope = message[UDB_V3_MESSAGE_FIELD];
  if (!isPlainRecord(envelope)) return null;
  const raw = envelope[isolationKey.trim()];
  if (!isPlainRecord(raw)) return null;
  if (raw['kind'] === 'snap' || raw['kind'] === 'delta') {
    return raw as unknown as UdbV3SlotFrame;
  }
  return null;
}

/**
 * Replays one per-sheet delta onto a dormant table's last full snapshot
 * using the shared codec applier, so row upserts/deletes/reorders and
 * `metaPatch` changes (name, orderNo, source/update/export config) land
 * on the restore snapshot exactly as they landed on the live catalog.
 * Returns the pre-delta snapshot unchanged when no full sheet exists yet
 * (delta-only sheets stay unrestorable and surface as integrity issues).
 */
function applySheetDeltaToSnapshot(sheet: TableSheet | null, delta: UdbV3SheetDelta): TableSheet | null {
  if (!sheet || !isSheetKey(delta.sheetKey)) return sheet;
  try {
    const single: TableCatalog = {
      mate: minimalCatalogMate(),
      [delta.sheetKey]: deepCloneSheet(sheet),
    };
    const next = applyDeltaToCatalog(single, { sheets: [delta] });
    const updated = next[delta.sheetKey];
    if (!updated || typeof updated !== 'object' || !('content' in updated)) return sheet;
    return deepCloneSheet(updated as TableSheet);
  } catch {
    return sheet;
  }
}

function presetNameFromUnknownRecord(value: unknown): string | undefined {
  if (!isPlainRecord(value)) return undefined;
  for (const key of ['presetName', 'name', 'templatePresetName']) {
    const raw = value[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return undefined;
}

/**
 * Resolves the real template preset name a dormant table was sourced
 * from, when the chat/settings carry one: migrated chat-meta scoped
 * template payload first, then the legacy first-message scoped config,
 * then this chat's template override / the active global preset.
 * Returns undefined when nothing names the source (display layer then
 * honestly shows "未记录" instead of a fabricated name).
 */
function resolveSourcePresetName(
  chat: readonly unknown[],
  isolationKey: string,
): string | undefined {
  try {
    const meta = new UdbChatMetaStore().readChatMeta(
      chat as unknown as Parameters<UdbChatMetaStore['readChatMeta']>[0],
    );
    const scoped = meta?.scopedConfigs[isolationKey] ?? meta?.scopedConfigs[''];
    const fromMeta = presetNameFromUnknownRecord(isPlainRecord(scoped?.['template']) ? scoped['template'] : undefined)
      ?? presetNameFromUnknownRecord(scoped);
    if (fromMeta) return fromMeta;
  } catch {
    // Meta unreadable: fall through to the legacy/settings sources.
  }
  const first = chat[0];
  if (isPlainRecord(first)) {
    const legacyScoped = first['TavernDB_ACU_ScopedConfig'];
    if (isPlainRecord(legacyScoped)) {
      const templateSection = legacyScoped['template'];
      if (isPlainRecord(templateSection)) {
        const byIsolation = presetNameFromUnknownRecord(templateSection[isolationKey]);
        if (byIsolation) return byIsolation;
        const direct = presetNameFromUnknownRecord(templateSection);
        if (direct) return direct;
      }
    }
  }
  const bridge = getUiBridge();
  if (bridge) {
    try {
      const profile = bridge.runtime.services.settings.getActiveProfile();
      const chatId = String(bridge.runtime.services.host.getChatId() ?? '');
      const overrides = isPlainRecord(profile.sections['chatTemplateOverrides'])
        ? profile.sections['chatTemplateOverrides']
        : null;
      const overrideName = chatId && overrides ? overrides[chatId] : undefined;
      if (typeof overrideName === 'string' && overrideName.trim()) return overrideName.trim();
      const activeName = profile.activeTemplatePresetName?.trim();
      if (activeName) return activeName;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function evaluateWakeGuards(
  sheetKey: string,
  restore: TableSheet | null,
  currentCatalog: TableCatalog,
): { canWake: boolean; reason?: string } {
  if (!restore || !Array.isArray(restore.content) || !Array.isArray(restore.content[0])) {
    return { canWake: false, reason: '休眠数据快照缺失或损坏，无法唤醒。' };
  }
  const derivedKey = buildStableSheetKeyCandidate(restore.name);
  if (!derivedKey || derivedKey !== sheetKey) {
    return {
      canWake: false,
      reason: '该表的历史标识与当前名称派生结果不一致（可能休眠前后经历过改名），暂不支持自动唤醒。',
    };
  }
  const canonical = canonicalizeDisplayName(restore.name);
  if (canonical) {
    const conflict = getSortedSheets(currentCatalog).find(
      entry => entry.sheetKey !== sheetKey && canonicalizeDisplayName(entry.sheet.name) === canonical,
    );
    if (conflict) {
      return {
        canWake: false,
        reason: `当前模板已存在同名表「${restore.name}」，唤醒会导致数据合并歧义；请先重命名现役表。`,
      };
    }
  }
  return { canWake: true };
}

export function useDormantData() {
  const dialogStore = useDialogStore();
  const toast = useToastStore();

  const dormantTables = ref<DormantTableEntry_ACU[]>([]);
  const dormantColumns = ref<DormantColumnEntry_ACU[]>([]);
  const integrityIssues = ref<DormantIntegrityIssue_ACU[]>([]);
  const listError = ref<string | null>(null);
  const busyAction = ref<string | null>(null);
  const loaded = ref(false);
  // Latest full restore snapshots derived during refresh, keyed by sheetKey.
  // Wake re-reads this map (after scope/confirm revalidation) rather than
  // trusting the possibly stale list entry handed in by the view.
  const restoreBySheetKey = new Map<string, TableSheet | null>();

  const isEmpty = computed(
    () => dormantTables.value.length === 0 && dormantColumns.value.length === 0,
  );

  function deriveDormantTables(
    catalog: TableCatalog,
    isolationKey: string,
  ): { entries: DormantTableEntry_ACU[]; issues: DormantIntegrityIssue_ACU[] } {
    const bridge = getUiBridge();
    const chat = bridge?.runtime.services.host.getChat() ?? [];
    const currentKeys = new Set(getSortedSheets(catalog).map(entry => entry.sheetKey));
    const history = new Map<string, DormantHistoryRecord>();
    const ensure = (sheetKey: string): DormantHistoryRecord => {
      const existing = history.get(sheetKey);
      if (existing) return existing;
      const created: DormantHistoryRecord = { sheetKey, lastFullSheet: null, lastSeenMessageIndex: -1 };
      history.set(sheetKey, created);
      return created;
    };

    let previousPresent = new Set<string>();
    for (let index = 0; index < chat.length; index += 1) {
      const frame = readSlotFrame(chat[index], isolationKey);
      if (!frame) continue;
      const presentNow = new Set<string>();
      if (frame.kind === 'snap') {
        let decoded: TableCatalog | null = null;
        try {
          decoded = decodeCatalogCompact(frame.catalog);
        } catch {
          decoded = null;
        }
        if (decoded) {
          for (const { sheetKey, sheet } of getSortedSheets(decoded)) {
            const record = ensure(sheetKey);
            record.lastFullSheet = deepCloneSheet(sheet);
            record.lastSeenMessageIndex = index;
            record.lastSeenAtTime = frame.createdAt;
            delete record.droppedAtMessageIndex;
            delete record.droppedAtTime;
            presentNow.add(sheetKey);
          }
        }
      } else {
        const delta = frame.delta;
        for (const compact of delta.addedSheets ?? []) {
          if (!isSheetKey(compact.sheetKey)) continue;
          const record = ensure(compact.sheetKey);
          const decodedSheet = decodeStandaloneSheet(compact);
          if (decodedSheet) {
            record.lastFullSheet = decodedSheet;
          }
          record.lastSeenMessageIndex = index;
          record.lastSeenAtTime = frame.createdAt;
          delete record.droppedAtMessageIndex;
          delete record.droppedAtTime;
          presentNow.add(compact.sheetKey);
        }
        for (const sheetDelta of delta.sheets ?? []) {
          if (!isSheetKey(sheetDelta.sheetKey)) continue;
          const record = ensure(sheetDelta.sheetKey);
          // Replay the delta onto the last full snapshot so a dormant
          // table wakes with its LATEST rows/meta, not the stale snapshot
          // from up to a dozen frames ago (PR-23). Delta-only sheets have
          // no full sheet to replay onto and stay unrestorable.
          record.lastFullSheet = applySheetDeltaToSnapshot(record.lastFullSheet, sheetDelta);
          record.lastSeenMessageIndex = index;
          record.lastSeenAtTime = frame.createdAt;
          delete record.droppedAtMessageIndex;
          delete record.droppedAtTime;
          presentNow.add(sheetDelta.sheetKey);
        }
        for (const sheetKey of delta.droppedSheetKeys ?? []) {
          if (!isSheetKey(sheetKey)) continue;
          const record = ensure(sheetKey);
          if (record.droppedAtMessageIndex === undefined) {
            record.droppedAtMessageIndex = index;
            record.droppedAtTime = frame.createdAt;
          }
        }
      }
      // Sheets present in the previous frame-state but absent from this
      // snapshot frame were dropped at this floor.
      if (frame.kind === 'snap') {
        for (const sheetKey of previousPresent) {
          if (presentNow.has(sheetKey)) continue;
          const record = ensure(sheetKey);
          if (record.droppedAtMessageIndex === undefined) {
            record.droppedAtMessageIndex = index;
            record.droppedAtTime = frame.createdAt;
          }
        }
      }
      previousPresent = presentNow;
    }

    const entries: DormantTableEntry_ACU[] = [];
    const issues: DormantIntegrityIssue_ACU[] = [];
    const sourcePresetName = resolveSourcePresetName(chat, isolationKey);
    restoreBySheetKey.clear();
    for (const record of history.values()) {
      if (currentKeys.has(record.sheetKey)) {
        restoreBySheetKey.set(record.sheetKey, record.lastFullSheet ? deepCloneSheet(record.lastFullSheet) : null);
        continue;
      }
      const restore = record.lastFullSheet;
      restoreBySheetKey.set(record.sheetKey, restore ? deepCloneSheet(restore) : null);
      if (!restore) {
        issues.push({
          sheetKey: record.sheetKey,
          kind: 'missing_restore_data',
          message: `休眠表 ${record.sheetKey} 的恢复数据缺失：找不到完整的休眠快照，该表无法唤醒，且在旧楼层被清理后数据将永久丢失。`,
        });
      } else if (!Array.isArray(restore.content) || !Array.isArray(restore.content[0])) {
        issues.push({
          sheetKey: record.sheetKey,
          name: restore.name || record.sheetKey,
          kind: 'corrupt_restore_data',
          message: `休眠表「${restore.name || record.sheetKey}」的恢复数据已损坏（缺少有效表头），该表无法唤醒；请在旧楼层被清理前导出备份。`,
        });
      }
      const headers = restore && Array.isArray(restore.content[0]) ? restore.content[0] : [];
      const guards = evaluateWakeGuards(record.sheetKey, restore, catalog);
      entries.push({
        sheetKey: record.sheetKey,
        name: restore?.name || record.sheetKey,
        rowCount: restore ? Math.max(0, restore.content.length - 1) : 0,
        columnCount: Math.max(0, headers.length - 1),
        hiddenAt: record.droppedAtTime ?? record.lastSeenAtTime,
        hiddenAtMessageIndex: record.droppedAtMessageIndex ?? (record.lastSeenMessageIndex >= 0 ? record.lastSeenMessageIndex : undefined),
        hiddenAtTime: record.droppedAtTime ?? record.lastSeenAtTime,
        ...(sourcePresetName ? { sourcePresetName } : {}),
        canWake: guards.canWake,
        ...(guards.reason ? { wakeBlockedReason: guards.reason } : {}),
      });
    }
    entries.sort((a, b) => a.sheetKey.localeCompare(b.sheetKey));
    return { entries, issues };
  }

  function refresh(): void {
    busyAction.value = 'refresh';
    try {
      const bridge = getUiBridge();
      const catalog = bridge ? bridge.runtime.services.table.getCatalog() : null;
      const nextColumns: DormantColumnEntry_ACU[] = [];
      const errors: string[] = [];
      let nextTables: DormantTableEntry_ACU[] = [];
      let nextIssues: DormantIntegrityIssue_ACU[] = [];

      if (catalog) {
        for (const { sheetKey, sheet } of getSortedSheets(catalog)) {
          try {
            const projection = getSheetColumnProjection(sheet);
            for (const col of projection.columns) {
              if (col.hidden) {
                nextColumns.push({
                  sheetKey,
                  sheetName: sheet.name || sheetKey,
                  hiddenName: col.physicalName,
                  header: col.header || col.physicalName,
                });
              }
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            errors.push(`${sheet.name || sheetKey}: ${message}`);
            nextIssues.push({
              sheetKey,
              name: sheet.name || sheetKey,
              kind: 'corrupt_restore_data',
              message: `表「${sheet.name || sheetKey}」的休眠列投影异常：${message}`,
            });
          }
        }
        try {
          const isolationKey = bridge?.runtime.services.settings.getActiveIsolationCode() ?? '';
          const derived = deriveDormantTables(catalog, isolationKey);
          nextTables = derived.entries;
          nextIssues = [...nextIssues, ...derived.issues];
        } catch (error) {
          errors.push(`休眠表历史读取失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }

      dormantTables.value = nextTables;
      dormantColumns.value = nextColumns;
      integrityIssues.value = nextIssues;
      listError.value = errors.length > 0 ? errors.join('；') : null;
      loaded.value = true;
    } finally {
      busyAction.value = null;
    }
  }

  async function wakeTable(entry: DormantTableEntry_ACU): Promise<boolean> {
    if (busyAction.value) return false;
    if (!entry.canWake) {
      toast.error(entry.wakeBlockedReason || '该休眠表当前不可唤醒。');
      return false;
    }
    const scope = captureChatActionScope_ACU();
    const confirmed = await dialogStore.confirm({
      title: '唤醒休眠表',
      message: `将表「${entry.name}」（${entry.rowCount} 行 · ${entry.columnCount} 列）恢复到当前模板？其休眠前的数据将一并复原。`,
      confirmLabel: '唤醒',
      confirmVariant: 'primary',
    });
    if (!confirmed) return false;
    if (!isChatActionScopeCurrent_ACU(scope)) {
      toast.error(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
      return false;
    }
    busyAction.value = `wake:${entry.sheetKey}`;
    try {
      const bridge = getUiBridge();
      const catalog = bridge?.runtime.services.table.getCatalog();
      if (!bridge || !catalog) {
        toast.error(`唤醒表「${entry.name}」失败：找不到目标表。`);
        return false;
      }
      // Re-derive the restore snapshot for the CURRENT chat scope instead
      // of trusting the list entry captured before the confirmation.
      const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
      deriveDormantTables(catalog, isolationKey);
      const restore = restoreBySheetKey.get(entry.sheetKey) ?? null;
      const guards = evaluateWakeGuards(entry.sheetKey, restore, catalog);
      if (!guards.canWake || !restore) {
        toast.error(guards.reason || `唤醒表「${entry.name}」失败：休眠快照不可用。`);
        return false;
      }
      await bridge.runtime.services.table.upsertSheet(entry.sheetKey, deepCloneSheet(restore));
      toast.success(`已唤醒休眠表「${restore.name || entry.name}」。`, { muteable: false });
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `唤醒表「${entry.name}」失败。`);
      return false;
    } finally {
      busyAction.value = null;
      refresh();
    }
  }

  async function wakeColumn(entry: DormantColumnEntry_ACU): Promise<boolean> {
    if (busyAction.value) return false;
    const scope = captureChatActionScope_ACU();
    const confirmed = await dialogStore.confirm({
      title: '唤醒休眠列',
      message: `将表「${entry.sheetName}」的列「${entry.header}」恢复为可见？该列的既有数据将一并复原。`,
      confirmLabel: '唤醒',
      confirmVariant: 'primary',
    });
    if (!confirmed) return false;
    if (!isChatActionScopeCurrent_ACU(scope)) {
      toast.error(CHAT_ACTION_SCOPE_CHANGED_MESSAGE_ACU);
      return false;
    }
    busyAction.value = `wake:${entry.sheetKey}:${entry.hiddenName}`;
    try {
      const bridge = getUiBridge();
      const catalog = bridge?.runtime.services.table.getCatalog();
      const sheetEntry = catalog?.[entry.sheetKey];
      if (!bridge || !sheetEntry || typeof sheetEntry !== 'object' || !('content' in sheetEntry)) {
        toast.error(`唤醒列「${entry.header}」失败：找不到目标表。`);
        return false;
      }
      const nextSheet = deepCloneSheet(sheetEntry);
      const hidden = nextSheet.sourceData.hiddenPhysicalColumns ?? [];
      const remaining = hidden.filter(
        col => col.toLowerCase() !== entry.hiddenName.toLowerCase(),
      );
      if (remaining.length === hidden.length) {
        toast.error(`唤醒列「${entry.header}」失败：该列已不在休眠集中。`);
        return false;
      }
      nextSheet.sourceData.hiddenPhysicalColumns = remaining;
      if (nextSheet.sourceData.hiddenPhysicalColumns.length === 0) {
        delete nextSheet.sourceData.hiddenPhysicalColumns;
      }
      await bridge.runtime.services.table.upsertSheet(entry.sheetKey, nextSheet);
      toast.success(`已唤醒表「${entry.sheetName}」的列「${entry.header}」。`, { muteable: false });
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `唤醒列「${entry.header}」失败。`);
      return false;
    } finally {
      busyAction.value = null;
      refresh();
    }
  }

  return {
    dormantTables,
    dormantColumns,
    integrityIssues,
    listError,
    busyAction,
    loaded,
    isEmpty,
    refresh,
    wakeTable,
    wakeColumn,
  };
}
