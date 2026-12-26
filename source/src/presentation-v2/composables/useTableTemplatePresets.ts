import { computed, getCurrentScope, onScopeDispose, ref } from 'vue';
import { createEmptySheet, type PlacementConfig, type TableCatalog } from '../../core/table-model';
import type { ApplyTemplateCatalogOptions, ApplyTemplateCatalogResult } from '../../domain/table/table-domain';
import { getUiBridge } from '../../ui-bridge/runtime-context';
import { useDialogStore } from '../stores/dialog-store';
import { useToastStore } from '../stores/toast-store';
import { ensureTemplateRecoveryReady_ACU } from './useTemplateRecoveryGuard';
import { promptFollowGlobalAfterSetDefault_ACU, runFollowGlobalTemplateFlow_ACU } from './templateFollowGlobalFlow';
import {
  applyTemplateWithDestructiveConfirm_ACU,
  computeDestructiveTemplateBlockers_ACU,
} from './template-destructive-confirm';
import type { SettingsSnapshot } from '../../domain/contracts';
import { DEFAULT_TABLE_TEMPLATE_JSON } from '../../domain/settings/default-table-template';
import { computeCatalogFingerprint } from '../../domain/assistants/template-assistant';
import { resolveActiveTemplateJson } from '../../domain/settings/template-preset-manager';
import { UdbChatMetaStore } from '../../infra/persistence/chat-meta-store';
import { downloadJsonToHost_ACU } from '../bootstrap/host-download';

interface TemplateApplicableTableDomain {
  applyTemplateCatalog(
    templateCatalog: TableCatalog,
    options?: ApplyTemplateCatalogOptions,
  ): Promise<ApplyTemplateCatalogResult>;
}

function hasApplyTemplateCatalog(table: unknown): table is TemplateApplicableTableDomain {
  return (
    table !== null
    && typeof table === 'object'
    && 'applyTemplateCatalog' in table
    && typeof (table as Record<string, unknown>)['applyTemplateCatalog'] === 'function'
  );
}

function parseTemplateCatalogJson(rawJson: string): TableCatalog | null {
  if (!rawJson || !rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (!Object.keys(record).some(key => key.startsWith('sheet_'))) return null;
    if (!record['mate'] || typeof record['mate'] !== 'object') {
      return {
        mate: {
          type: 'chatSheets',
          version: 1,
          updateConfigUiSentinel: -1,
          globalInjectionConfig: {
            readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
            wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
          },
        },
        ...record,
      } as TableCatalog;
    }
    return record as TableCatalog;
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T;
}

const IMPORT_DEFAULT_PLACEMENT_ACU: PlacementConfig = {
  position: 'at_depth_as_system',
  depth: 2,
  order: 10000,
};

function normalizeImportedPlacement_ACU(raw: unknown, fallback: PlacementConfig): PlacementConfig {
  if (!isPlainRecord(raw)) return { ...fallback };
  const position = typeof raw['position'] === 'string' && raw['position'].trim()
    ? raw['position']
    : fallback.position;
  const depthRaw = raw['depth'];
  const depthValue = typeof depthRaw === 'number' ? depthRaw : Number(depthRaw);
  const orderRaw = raw['order'];
  const orderValue = typeof orderRaw === 'number' ? orderRaw : Number(orderRaw);
  return {
    position,
    depth: Number.isFinite(depthValue) ? depthValue : fallback.depth,
    order: Number.isFinite(orderValue) ? orderValue : fallback.order,
  };
}

const IMPORT_UPDATE_CONFIG_FIELDS_ACU = [
  'uiSentinel',
  'contextDepth',
  'updateFrequency',
  'batchSize',
  'skipFloors',
] as const;

const IMPORT_LEGACY_SENTINEL_FIELDS_ACU = [
  'contextDepth',
  'updateFrequency',
  'batchSize',
  'skipFloors',
] as const;

/**
 * TB-11 (d681465c `parseImportedTemplateData_ACU` parity): fully normalize an
 * imported template so minimal/legacy exports work reliably. Fills `mate`
 * (incl. global injection placements + the updateConfig `-1` sentinel
 * migration for legacy `0` values) and, per sheet, `uid`, `sourceData`,
 * `updateConfig`, `exportConfig`, and `orderNo` defaults. Unknown extra
 * fields on sheets/configs are preserved. Returns null when the payload is
 * not a template object with at least one `sheet_*` entry carrying a header
 * row.
 */
export function normalizeImportedTemplateCatalog_ACU(raw: unknown): TableCatalog | null {
  let parsed: unknown = raw;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed) as unknown;
      for (let depth = 0; depth < 2 && typeof parsed === 'string'; depth += 1) {
        const inner = (parsed as string).trim();
        if (!inner) return null;
        parsed = JSON.parse(inner) as unknown;
      }
    } catch {
      return null;
    }
  }
  if (!isPlainRecord(parsed)) return null;

  const sheetKeys = Object.keys(parsed).filter(key => key.startsWith('sheet_'));
  if (sheetKeys.length === 0) return null;

  const rawMate = isPlainRecord(parsed['mate']) ? parsed['mate'] : {};
  // Baseline `parseImportedTemplateData_ACU` rejects a present-but-wrong
  // mate.type; a missing mate/type is filled with defaults below.
  if (rawMate['type'] !== undefined && rawMate['type'] !== 'chatSheets') return null;
  const alreadyMigrated = rawMate['updateConfigUiSentinel'] === -1;
  const rawGlobalInjection = isPlainRecord(rawMate['globalInjectionConfig'])
    ? rawMate['globalInjectionConfig']
    : {};
  const mate: Record<string, unknown> = {
    ...cloneJsonValue(rawMate),
    type: 'chatSheets',
    version: typeof rawMate['version'] === 'number' && Number.isFinite(rawMate['version'])
      ? rawMate['version']
      : 1,
    updateConfigUiSentinel: -1,
    globalInjectionConfig: {
      readableEntryPlacement: normalizeImportedPlacement_ACU(
        rawGlobalInjection['readableEntryPlacement'],
        IMPORT_DEFAULT_PLACEMENT_ACU,
      ),
      wrapperPlacement: normalizeImportedPlacement_ACU(
        rawGlobalInjection['wrapperPlacement'],
        IMPORT_DEFAULT_PLACEMENT_ACU,
      ),
    },
  };

  const catalog: Record<string, unknown> = { mate };
  for (let sheetIndex = 0; sheetIndex < sheetKeys.length; sheetIndex += 1) {
    const sheetKey = sheetKeys[sheetIndex]!;
    const sheetRaw = parsed[sheetKey];
    if (!isPlainRecord(sheetRaw)) return null;
    const content = sheetRaw['content'];
    if (!Array.isArray(content) || content.length === 0 || !Array.isArray(content[0]) || content[0].length === 0) {
      return null;
    }
    // `name` stays required (baseline parity); the TB-11 defaulting covers
    // mate/sourceData/updateConfig/exportConfig/orderNo/uid, not the name.
    if (typeof sheetRaw['name'] !== 'string' || !sheetRaw['name'].trim()) return null;
    const name = sheetRaw['name'];
    const uid = typeof sheetRaw['uid'] === 'string' && sheetRaw['uid'].trim()
      ? sheetRaw['uid']
      : sheetKey;
    const orderNoRaw = sheetRaw['orderNo'];
    const orderNo = typeof orderNoRaw === 'number' && Number.isFinite(orderNoRaw)
      ? orderNoRaw
      : sheetIndex;
    const defaults = createEmptySheet({
      uid,
      name,
      headers: content[0] as Array<string | number | null>,
      orderNo,
    });

    // sourceData: string fields default to ''; provided strings win; list /
    // record extras (ddl, hiddenPhysicalColumns, aliases) are preserved.
    const rawSourceData = isPlainRecord(sheetRaw['sourceData']) ? sheetRaw['sourceData'] : {};
    const sourceData: Record<string, unknown> = { ...cloneJsonValue(rawSourceData) };
    for (const field of ['note', 'initNode', 'deleteNode', 'updateNode', 'insertNode'] as const) {
      sourceData[field] = typeof rawSourceData[field] === 'string'
        ? rawSourceData[field]
        : defaults.sourceData[field];
    }
    if (rawSourceData['ddl'] !== undefined && typeof rawSourceData['ddl'] !== 'string') {
      delete sourceData['ddl'];
    }
    if (rawSourceData['hiddenPhysicalColumns'] !== undefined && !Array.isArray(rawSourceData['hiddenPhysicalColumns'])) {
      delete sourceData['hiddenPhysicalColumns'];
    }
    if (rawSourceData['tableAliases'] !== undefined && !Array.isArray(rawSourceData['tableAliases'])) {
      delete sourceData['tableAliases'];
    }
    if (rawSourceData['columnAliases'] !== undefined && !isPlainRecord(rawSourceData['columnAliases'])) {
      delete sourceData['columnAliases'];
    }

    // updateConfig: known sentinel fields default to -1; legacy `0` values
    // migrate to -1 unless the template was already sentinel-migrated.
    const rawUpdateConfig = isPlainRecord(sheetRaw['updateConfig']) ? sheetRaw['updateConfig'] : {};
    const updateConfig: Record<string, unknown> = { ...cloneJsonValue(rawUpdateConfig) };
    for (const field of IMPORT_UPDATE_CONFIG_FIELDS_ACU) {
      const value = rawUpdateConfig[field];
      updateConfig[field] = typeof value === 'number' && Number.isFinite(value) ? value : -1;
    }
    if (!alreadyMigrated) {
      updateConfig['uiSentinel'] = -1;
      for (const field of IMPORT_LEGACY_SENTINEL_FIELDS_ACU) {
        if (updateConfig[field] === 0) updateConfig[field] = -1;
      }
    }

    // exportConfig: overlay provided fields on the canonical defaults, then
    // repair any required field that is missing or wrongly typed.
    const rawExportConfig = isPlainRecord(sheetRaw['exportConfig']) ? sheetRaw['exportConfig'] : {};
    const exportConfig: Record<string, unknown> = {
      ...cloneJsonValue(defaults.exportConfig),
      ...cloneJsonValue(rawExportConfig),
    };
    for (const field of ['enabled', 'splitByRow', 'preventRecursion', 'extraIndexEnabled'] as const) {
      if (typeof exportConfig[field] !== 'boolean') exportConfig[field] = defaults.exportConfig[field];
    }
    for (const field of ['entryName', 'entryType', 'keywords', 'injectionTemplate', 'extraIndexEntryName', 'extraIndexInjectionTemplate'] as const) {
      if (typeof exportConfig[field] !== 'string') exportConfig[field] = defaults.exportConfig[field];
    }
    if (!Array.isArray(exportConfig['extraIndexColumns'])) {
      exportConfig['extraIndexColumns'] = [...defaults.exportConfig.extraIndexColumns];
    }
    if (!isPlainRecord(exportConfig['extraIndexColumnModes'])) {
      exportConfig['extraIndexColumnModes'] = { ...defaults.exportConfig.extraIndexColumnModes };
    }
    exportConfig['entryPlacement'] = normalizeImportedPlacement_ACU(
      rawExportConfig['entryPlacement'],
      defaults.exportConfig.entryPlacement,
    );
    exportConfig['extraIndexPlacement'] = normalizeImportedPlacement_ACU(
      rawExportConfig['extraIndexPlacement'],
      defaults.exportConfig.extraIndexPlacement,
    );
    exportConfig['fixedEntryPlacement'] = normalizeImportedPlacement_ACU(
      rawExportConfig['fixedEntryPlacement'],
      defaults.exportConfig.fixedEntryPlacement,
    );
    exportConfig['fixedIndexPlacement'] = normalizeImportedPlacement_ACU(
      rawExportConfig['fixedIndexPlacement'],
      defaults.exportConfig.fixedIndexPlacement,
    );

    catalog[sheetKey] = {
      ...cloneJsonValue(sheetRaw),
      uid,
      name,
      content: cloneJsonValue(content),
      sourceData,
      updateConfig,
      exportConfig,
      orderNo,
    };
  }

  return catalog as TableCatalog;
}

/**
 * Resolves the template JSON a preset selection will actually apply.
 * For the default preset (`''`) this must NOT fall back to
 * `getActiveTemplateJson()` while the previous preset is still active —
 * that returns the stale previous preset JSON and would bypass the
 * destructive confirmation. Instead resolve as if the active preset were
 * already cleared (custom template for this isolation code, otherwise
 * the built-in default template).
 */
function resolveTargetTemplateJson(
  settings: { getSnapshot(): SettingsSnapshot },
  normalizedPresetName: string,
): string {
  const snapshot = settings.getSnapshot();
  if (normalizedPresetName) {
    return snapshot.templatePresets[normalizedPresetName]?.templateJson ?? '';
  }
  return resolveActiveTemplateJson({
    ...snapshot,
    profile: { ...snapshot.profile, activeTemplatePresetName: '' },
  });
}

async function applyLiveTemplateJson(rawJson: string): Promise<ApplyTemplateCatalogResult | null> {
  const bridge = getUiBridge();
  if (!bridge) return null;
  const tableDomain = bridge.runtime.services.table;
  if (
    !tableDomain.isSqlReadReady()
    || bridge.runtime.services.host.getChatLength() === 0
    || !hasApplyTemplateCatalog(tableDomain)
  ) {
    return null;
  }
  const parsedCatalog = parseTemplateCatalogJson(rawJson);
  if (!parsedCatalog) return null;
  return tableDomain.applyTemplateCatalog(parsedCatalog, { preserveExistingRows: true });
}

interface DestructiveApplyOutcome {
  saved?: boolean;
  error?: string;
  blockers?: string[];
}

function isCancelledDestructiveOutcome(result: DestructiveApplyOutcome | null | undefined): boolean {
  return !!result
    && result.saved === false
    && !result.error
    && Array.isArray(result.blockers)
    && result.blockers.length > 0;
}

interface ChatTemplateArchiveEntry_ACU {
  id: string;
  label: string;
  presetName: string;
  catalog: TableCatalog;
}

function archiveCatalogFromEntry(entry: Record<string, unknown>): TableCatalog | null {
  const candidates: unknown[] = [entry['templateJson'], entry['templateStr'], entry['data'], entry['catalog']];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const parsed = parseTemplateCatalogJson(candidate);
      if (parsed) return parsed;
    } else if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const parsed = parseTemplateCatalogJson(JSON.stringify(candidate));
      if (parsed) return parsed;
    }
  }
  return null;
}

/**
 * Reads legacy chat template archives migrated into chat-meta scoped
 * configs, when present. v3 has no archive writer of its own, so this
 * stays empty for chats without migrated archives (and the UI button
 * remains honestly disabled for them).
 */
function readChatTemplateArchives(): ChatTemplateArchiveEntry_ACU[] {
  const bridge = getUiBridge();
  if (!bridge) return [];
  try {
    const chat = bridge.runtime.services.host.getChat();
    const meta = new UdbChatMetaStore().readChatMeta(chat);
    if (!meta) return [];
    const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
    const scoped = meta.scopedConfigs[isolationKey] ?? meta.scopedConfigs[''];
    if (!scoped || typeof scoped !== 'object') return [];
    const rawList = ['templateArchives', 'chatTemplateArchives', 'templateArchiveEntries']
      .map(key => (scoped as Record<string, unknown>)[key])
      .find(value => Array.isArray(value)) as unknown[] | undefined;
    if (!rawList) return [];
    const out: ChatTemplateArchiveEntry_ACU[] = [];
    rawList.forEach((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return;
      const record = item as Record<string, unknown>;
      const catalog = archiveCatalogFromEntry(record);
      if (!catalog) return;
      const presetName = typeof record['presetName'] === 'string' ? record['presetName'] : '';
      const label = typeof record['label'] === 'string' && record['label'].trim()
        ? record['label'].trim()
        : typeof record['name'] === 'string' && record['name'].trim()
          ? record['name'].trim()
          : `历史模板归档 ${index + 1}`;
      out.push({ id: `archive:${index}`, label, presetName, catalog });
    });
    return out;
  } catch {
    return [];
  }
}

export type TemplateScope = 'global' | 'chat' | 'runtime';

type MessageKind = 'success' | 'error' | 'info' | 'warning';
type ChatPresetSelectionKind = 'global' | 'snapshot' | 'runtime';
type PresetItem = { value: string; label: string; meta?: string };

const CHAT_GLOBAL_PRESET_VALUE_PREFIX = 'global:';
const CHAT_SNAPSHOT_PRESET_VALUE_PREFIX = 'snapshot:';
const RUNTIME_PRESET_VALUE = 'runtime:current';
const RUNTIME_TEMPLATE_LABEL = '当前生效模板（内存）';

function normalizePresetName(name: unknown): string {
  const value = String(name ?? '').trim();
  return value === '默认预设' ? '' : value;
}

function sanitizeFilename(name: string): string {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .trim();
  return cleaned || 'template';
}

function encodeChatPresetValue(kind: ChatPresetSelectionKind, name: string): string {
  return `${kind === 'snapshot' ? CHAT_SNAPSHOT_PRESET_VALUE_PREFIX : CHAT_GLOBAL_PRESET_VALUE_PREFIX}${encodeURIComponent(name || '')}`;
}

function decodeChatPresetValue(value: string): { kind: ChatPresetSelectionKind; name: string } {
  const raw = String(value || '');
  if (raw === RUNTIME_PRESET_VALUE) return { kind: 'runtime', name: '' };
  if (raw.startsWith(CHAT_SNAPSHOT_PRESET_VALUE_PREFIX)) {
    return {
      kind: 'snapshot',
      name: normalizePresetName(decodeURIComponent(raw.slice(CHAT_SNAPSHOT_PRESET_VALUE_PREFIX.length))),
    };
  }
  if (raw.startsWith(CHAT_GLOBAL_PRESET_VALUE_PREFIX)) {
    return {
      kind: 'global',
      name: normalizePresetName(decodeURIComponent(raw.slice(CHAT_GLOBAL_PRESET_VALUE_PREFIX.length))),
    };
  }
  return { kind: 'global', name: normalizePresetName(raw) };
}

function countTemplateSheets(templateSource: unknown): number | null {
  let obj: unknown = templateSource;
  if (typeof templateSource === 'string') {
    try {
      obj = JSON.parse(templateSource);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const count = Object.keys(obj).filter(key => key.startsWith('sheet_')).length;
  return count > 0 ? count : null;
}

function formatSheetCountMeta(templateSource: unknown): string | undefined {
  const count = countTemplateSheets(templateSource);
  return count ? `${count} 张表` : undefined;
}

function ensureUniqueName(baseName: string, existingNames: readonly string[]): string {
  const used = new Set(existingNames);
  if (!used.has(baseName)) return baseName;
  let i = 2;
  while (used.has(`${baseName} (${i})`)) i += 1;
  return `${baseName} (${i})`;
}

function readFileText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = event => resolve(String(event.target?.result || ''));
    reader.onerror = () => reject(new Error('读取模板文件失败'));
    reader.readAsText(file, 'UTF-8');
  });
}

function readChatOverrideForCurrentChat(): { overridden: boolean; presetName: string } {
  const bridge = getUiBridge();
  if (!bridge) return { overridden: false, presetName: '' };
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  if (!chatId) return { overridden: false, presetName: '' };
  const raw = bridge.runtime.services.settings.getActiveProfile().sections.chatTemplateOverrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { overridden: false, presetName: '' };
  }
  const map = raw as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(map, chatId)) {
    return { overridden: false, presetName: '' };
  }
  return { overridden: true, presetName: normalizePresetName(map[chatId]) };
}

export function useTableTemplatePresets() {
  const templateOperationController = new AbortController();
  if (getCurrentScope()) onScopeDispose(() => templateOperationController.abort());

  const dialogStore = useDialogStore();
  const toast = useToastStore();
  const busy = ref(false);
  const message = ref<{ kind: MessageKind; text: string } | null>(null);
  const globalPresetNames = ref<string[]>([]);
  const chatArchiveEntries = ref<Array<Record<string, unknown>>>([]);
  const selectedGlobalPreset = ref('');
  const selectedGlobalPresetValue = ref(encodeChatPresetValue('global', ''));
  const selectedChatPreset = ref(encodeChatPresetValue('global', ''));
  const selectedChatPresetLabel = ref('默认预设（全局）');
  const chatPresetItems = ref<PresetItem[]>([]);
  const chatArchiveItems = ref<PresetItem[]>([]);
  const activeTemplateScope = ref<'global' | 'chat'>('global');
  const runtimeTemplateItem = ref<PresetItem | null>(null);
  const runtimeDiffersFromLibrary = ref(false);
  const runtimeTemplateAvailable = ref(false);
  const chatSnapshotDiffersFromLibrary = ref(false);

  const isChatOverridden = computed(() => activeTemplateScope.value === 'chat');

  function refresh(): void {
    const bridge = getUiBridge();
    const presets = bridge ? bridge.runtime.services.settings.listTemplatePresets() : [];
    const names = presets.map(preset => preset.name);
    const activeGlobal = bridge
      ? normalizePresetName(bridge.runtime.services.settings.getActiveProfile().activeTemplatePresetName)
      : '';
    const override = readChatOverrideForCurrentChat();
    const catalog = bridge?.runtime.services.table.getCatalog();
    const hasRuntimeCatalog = Boolean(catalog && Object.keys(catalog).some(key => key.startsWith('sheet_')));

    const runtimeItem: PresetItem | null = hasRuntimeCatalog
      ? {
          value: RUNTIME_PRESET_VALUE,
          label: RUNTIME_TEMPLATE_LABEL,
          meta: formatSheetCountMeta(catalog),
        }
      : null;

    runtimeTemplateItem.value = runtimeItem;
    runtimeTemplateAvailable.value = runtimeItem !== null;
    // Schema fingerprint comparison against the library template this chat
    // is effectively using (override preset when overridden, otherwise the
    // active global template). Data-only edits do not flip these flags.
    let differs = false;
    if (catalog && hasRuntimeCatalog && bridge) {
      try {
        const snapshot = bridge.runtime.services.settings.getSnapshot();
        const libraryJson = override.overridden
          ? (override.presetName
            ? snapshot.templatePresets[override.presetName]?.templateJson ?? ''
            : DEFAULT_TABLE_TEMPLATE_JSON)
          : bridge.runtime.services.settings.getActiveTemplateJson();
        const libraryCatalog = libraryJson ? parseTemplateCatalogJson(libraryJson) : null;
        if (libraryCatalog) {
          differs = computeCatalogFingerprint(catalog) !== computeCatalogFingerprint(libraryCatalog);
        }
      } catch {
        differs = false;
      }
    }
    runtimeDiffersFromLibrary.value = differs;
    chatSnapshotDiffersFromLibrary.value = override.overridden ? differs : false;

    // UI-11 (d681465c parity): the default-preset entry carries its sheet
    // count, and the chat-snapshot entry spells out divergence from / loss
    // of the same-named library preset instead of silently looking identical.
    const defaultPresetMeta = formatSheetCountMeta(DEFAULT_TABLE_TEMPLATE_JSON);
    const items: PresetItem[] = [
      { value: encodeChatPresetValue('global', ''), label: '默认预设（全局）', meta: defaultPresetMeta },
    ];
    if (runtimeItem) items.push(runtimeItem);
    for (const preset of presets) {
      items.push({
        value: encodeChatPresetValue('global', preset.name),
        label: `${preset.name}（全局预设）`,
        meta: formatSheetCountMeta(preset.templateJson),
      });
    }
    if (override.overridden) {
      const value = encodeChatPresetValue('snapshot', override.presetName);
      if (!items.some(item => item.value === value)) {
        const libraryMissing = override.presetName !== '' && !names.includes(override.presetName);
        const metaParts = [formatSheetCountMeta(catalog)].filter(Boolean) as string[];
        if (libraryMissing) metaParts.push('库中已无同名预设');
        items.push({
          value,
          label: `${override.presetName || '默认预设'}（当前聊天快照）${differs && !libraryMissing ? '（内容已偏离库预设）' : ''}`,
          meta: metaParts.length > 0 ? metaParts.join(' · ') : undefined,
        });
      }
    }

    const nextSelectedChat = override.overridden
      ? encodeChatPresetValue('snapshot', override.presetName)
      : encodeChatPresetValue('global', activeGlobal);

    globalPresetNames.value = names;
    const archives = readChatTemplateArchives();
    chatArchiveEntries.value = archives.map(archive => ({
      id: archive.id,
      label: archive.label,
      presetName: archive.presetName,
    } as Record<string, unknown>));
    selectedGlobalPreset.value = activeGlobal;
    selectedGlobalPresetValue.value = encodeChatPresetValue('global', activeGlobal);
    selectedChatPreset.value = nextSelectedChat;
    selectedChatPresetLabel.value = items.find(item => item.value === nextSelectedChat)?.label || '默认预设（全局）';
    activeTemplateScope.value = override.overridden ? 'chat' : 'global';
    chatPresetItems.value = items;
    chatArchiveItems.value = archives.map(archive => ({
      value: archive.id,
      label: archive.label,
      meta: formatSheetCountMeta(archive.catalog),
    }));
  }

  async function run<T>(action: () => Promise<T> | T): Promise<T | null> {
    if (busy.value) {
      toast.info('模板切换正在进行中，请等待当前操作完成。');
      return null;
    }
    busy.value = true;
    message.value = null;
    try {
      return await action();
    } catch (error: unknown) {
      const text = error instanceof Error ? error.message : String(error || '操作失败。');
      message.value = { kind: 'error', text };
      toast.error(text);
      return null;
    } finally {
      busy.value = false;
      refresh();
    }
  }

  async function applyChatTemplateWithDestructiveConfirmation(
    apply: (destructiveChangeConfirmed: boolean, destructiveConfirmation?: string) => Promise<any>,
  ): Promise<any> {
    return applyTemplateWithDestructiveConfirm_ACU(apply, {
      signal: templateOperationController.signal,
      confirm: destructiveBlockers => dialogStore.confirm({
        title: '确认破坏性模板变更',
        message: `此模板变更会删除现有表或列：\n${destructiveBlockers.join('\n')}`,
        dangerMessage: '确认后将按原子提交执行。删除的数据只能通过聊天备份或 checkpoint 恢复。',
        confirmLabel: '确认删除并继续',
        cancelLabel: '取消',
        confirmVariant: 'danger',
      }),
    });
  }

  async function selectGlobalPreset(name: string): Promise<void> {
    const normalized = normalizePresetName(decodeChatPresetValue(name).name);
    await run(async () => {
      const bridge = getUiBridge();
      if (!bridge) throw new Error('运行时未绑定。');
      const settings = bridge.runtime.services.settings;
      const activeCode = settings.getActiveIsolationCode();
      const previousGlobalName = normalizePresetName(
        settings.getActiveProfile().activeTemplatePresetName,
      );

      const result = await applyChatTemplateWithDestructiveConfirmation(async (confirmed) => {
        if (!confirmed && !readChatOverrideForCurrentChat().overridden) {
          const rawJson = resolveTargetTemplateJson(settings, normalized);
          const blockers = computeDestructiveTemplateBlockers_ACU(
            bridge.runtime.services.table.getCatalog(),
            parseTemplateCatalogJson(rawJson),
          );
          if (blockers.length > 0) {
            return {
              saved: false,
              blockers,
              destructiveConfirmation: `confirm:${normalized}:${blockers.length}`,
            };
          }
        }
        const writeResult = await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          profile.activeTemplatePresetName = normalized;
        });
        return writeResult.ok
          ? { saved: true }
          : { saved: false, error: writeResult.error || '全局模板预设切换失败。' };
      });
      if (isCancelledDestructiveOutcome(result)) {
        message.value = { kind: 'info', text: '已取消全局模板预设切换。' };
        return;
      }
      if (!result || result.saved === false) {
        throw new Error(result?.error || '全局模板预设切换失败。');
      }
      if (!readChatOverrideForCurrentChat().overridden) {
        const rawJson = resolveTargetTemplateJson(settings, normalized);
        const applied = await applyLiveTemplateJson(rawJson);
        if (applied && !applied.ok) {
          // Settings already point at the new preset but the catalog did
          // not switch: roll the global pointer back and fail loudly.
          await settings.withWrite(draft => {
            const profile = draft.profiles[activeCode];
            if (profile) profile.activeTemplatePresetName = previousGlobalName;
          });
          throw new Error('全局模板预设已保存设置，但应用到当前聊天失败，已回滚默认预设指向。');
        }
      }
      message.value = null;
      if (readChatOverrideForCurrentChat().overridden) {
        await promptFollowGlobalAfterSetDefault_ACU({
          dialogStore,
          toast,
          signal: templateOperationController.signal,
          newDefaultName: normalized,
        });
      }
    });
  }

  async function followGlobalTemplate(): Promise<void> {
    await run(async () => {
      await runFollowGlobalTemplateFlow_ACU({
        dialogStore,
        toast,
        signal: templateOperationController.signal,
      });
      message.value = null;
    });
  }

  async function selectChatPreset(name: string): Promise<void> {
    const selection = decodeChatPresetValue(name);
    if (selection.kind === 'runtime') return;
    const normalized = normalizePresetName(selection.name);
    await run(async () => {
      const guard = await ensureTemplateRecoveryReady_ACU('switch-template');
      if (!guard.success) return;
      const bridge = getUiBridge();
      if (!bridge) throw new Error('运行时未绑定。');
      const settings = bridge.runtime.services.settings;
      const activeCode = settings.getActiveIsolationCode();
      const chatId = bridge.runtime.services.host.getChatId() ?? '';
      const previousOverride = readChatOverrideForCurrentChat();

      const result = await applyChatTemplateWithDestructiveConfirmation(async (confirmed) => {
        if (!confirmed) {
          const rawJson = resolveTargetTemplateJson(settings, normalized);
          const blockers = computeDestructiveTemplateBlockers_ACU(
            bridge.runtime.services.table.getCatalog(),
            parseTemplateCatalogJson(rawJson),
          );
          if (blockers.length > 0) {
            return {
              saved: false,
              blockers,
              destructiveConfirmation: `confirm:${normalized}:${blockers.length}`,
            };
          }
        }
        const writeResult = await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile || !chatId) return;
          const current = profile.sections.chatTemplateOverrides;
          const map = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          map[chatId] = normalized;
          profile.sections.chatTemplateOverrides = map;
        });
        return writeResult.ok
          ? { saved: true }
          : { saved: false, error: writeResult.error || '当前聊天模板预设切换失败。' };
      });
      if (isCancelledDestructiveOutcome(result)) {
        message.value = { kind: 'info', text: '已取消当前聊天模板切换。' };
        return;
      }
      if (!result || result.saved === false) {
        throw new Error(result?.error || '当前聊天模板预设切换失败。');
      }
      const rawJson = resolveTargetTemplateJson(settings, normalized);
      const applied = await applyLiveTemplateJson(rawJson);
      if (applied && !applied.ok) {
        await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile || !chatId) return;
          const current = profile.sections.chatTemplateOverrides;
          const map = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          if (previousOverride.overridden) map[chatId] = previousOverride.presetName;
          else delete map[chatId];
          profile.sections.chatTemplateOverrides = map;
        });
        throw new Error('当前聊天模板覆盖已保存设置，但应用到当前聊天失败，已回滚覆盖指向。');
      }
      message.value = null;
    });
  }

  async function restoreArchivedChatTemplate(archiveRef?: unknown): Promise<void> {
    await run(async () => {
      const archives = readChatTemplateArchives();
      if (archives.length === 0) {
        message.value = { kind: 'info', text: '当前聊天没有可恢复的历史模板归档。' };
        toast.info('当前聊天没有可恢复的历史模板归档。');
        return;
      }
      // UI-12 (d681465c parity): list EVERY archived snapshot and let the
      // user pick which one to restore — never silently force the latest.
      // An explicit string archive id (programmatic callers) skips the
      // picker; non-string refs (e.g. a click event) fall through to it.
      let selected: ChatTemplateArchiveEntry_ACU | undefined;
      if (typeof archiveRef === 'string' && archiveRef.trim()) {
        selected = archives.find(archive => archive.id === archiveRef.trim());
        if (!selected) throw new Error('找不到选择的历史模板归档。');
      } else {
        const selectedId = await dialogStore.choose({
          title: '恢复历史模板归档',
          message: '请选择要恢复为当前聊天表格模板的历史归档。恢复前会按当前数据恢复规则进行检查。',
          actions: archives.map(archive => {
            const metaParts = [formatSheetCountMeta(archive.catalog)].filter(Boolean) as string[];
            if (archive.presetName) metaParts.push(`来源: ${archive.presetName}`);
            const meta = metaParts.length > 0 ? metaParts.join(' · ') : undefined;
            return {
              value: archive.id,
              label: `${archive.label}${meta ? ` · ${meta}` : ''}`,
            };
          }),
          cancelLabel: '取消',
        });
        if (!selectedId) return;
        selected = archives.find(archive => archive.id === selectedId);
        if (!selected) throw new Error('找不到选择的历史模板归档。');
      }
      const latest = selected;
      const bridge = getUiBridge();
      if (!bridge) throw new Error('运行时未绑定。');
      const guard = await ensureTemplateRecoveryReady_ACU('switch-template');
      if (!guard.success) return;
      const settings = bridge.runtime.services.settings;
      const activeCode = settings.getActiveIsolationCode();
      const chatId = bridge.runtime.services.host.getChatId() ?? '';
      const result = await applyChatTemplateWithDestructiveConfirmation(async (confirmed) => {
        if (!confirmed) {
          const blockers = computeDestructiveTemplateBlockers_ACU(
            bridge.runtime.services.table.getCatalog(),
            latest.catalog,
          );
          if (blockers.length > 0) {
            return {
              saved: false,
              blockers,
              destructiveConfirmation: `archive:${latest.id}:${blockers.length}`,
            };
          }
        }
        const applied = await applyLiveTemplateJson(JSON.stringify(latest.catalog));
        return applied && !applied.ok
          ? { saved: false, error: '归档模板应用到当前聊天失败。' }
          : { saved: true };
      });
      if (isCancelledDestructiveOutcome(result)) {
        message.value = { kind: 'info', text: '已取消归档模板恢复。' };
        return;
      }
      if (!result || result.saved === false) {
        throw new Error(result?.error || '归档模板恢复失败。');
      }
      if (chatId) {
        const writeResult = await settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          const current = profile.sections.chatTemplateOverrides;
          const map = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          map[chatId] = latest.presetName;
          profile.sections.chatTemplateOverrides = map;
        });
        if (!writeResult.ok) {
          throw new Error(writeResult.error || '归档模板已应用，但聊天覆盖登记失败。');
        }
      }
      message.value = null;
      toast.success(`已恢复历史模板归档「${latest.label}」。`, { muteable: false });
    });
  }

  async function importPresetForCurrentChat(file: File): Promise<void> {
    await run(async () => {
      const bridge = getUiBridge();
      if (!bridge) throw new Error('运行时未绑定。');
      const content = await readFileText(file);
      const parsed = JSON.parse(content) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('导入的模板文件必须是 JSON 对象。');
      }
      // TB-11: fully normalize BEFORE anything is stored or applied —
      // minimal/legacy exports gain mate/sourceData/updateConfig/
      // exportConfig/orderNo/uid defaults (d681465c
      // `parseImportedTemplateData_ACU` parity). Sheets without a header
      // row fail normalization here.
      const importedCatalog = normalizeImportedTemplateCatalog_ACU(parsed);
      if (!importedCatalog) {
        throw new Error('导入的模板文件不是有效的表格模板（缺少 sheet_* 表或表头行）。');
      }
      const rawBase = file.name.replace(/\.json$/i, '').trim()
        || `导入模板_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`;
      const existingNames = bridge.runtime.services.settings.listTemplatePresets().map(p => p.name);
      const finalName = ensureUniqueName(rawBase, existingNames);
      const templateJson = JSON.stringify(importedCatalog);

      const guard = await ensureTemplateRecoveryReady_ACU('switch-template');
      if (!guard.success) return;

      const chatId = bridge.runtime.services.host.getChatId() ?? '';
      const activeCode = bridge.runtime.services.settings.getActiveIsolationCode();
      const previousOverride = readChatOverrideForCurrentChat();

      // Destructive confirmation BEFORE storing/applying anything: importing
      // a sparser template must not silently delete current columns.
      const confirmResult = await applyChatTemplateWithDestructiveConfirmation(async (confirmed) => {
        if (!confirmed) {
          const blockers = computeDestructiveTemplateBlockers_ACU(
            bridge.runtime.services.table.getCatalog(),
            importedCatalog,
          );
          if (blockers.length > 0) {
            return {
              saved: false,
              blockers,
              destructiveConfirmation: `import:${finalName}:${blockers.length}`,
            };
          }
        }
        return { saved: true };
      });
      if (isCancelledDestructiveOutcome(confirmResult)) {
        message.value = { kind: 'info', text: '已取消导入模板到当前聊天。' };
        return;
      }
      if (!confirmResult || confirmResult.saved === false) {
        throw new Error(confirmResult?.error || '导入模板到当前聊天失败。');
      }

      const upsert = await bridge.runtime.services.settings.upsertTemplatePreset({
        name: finalName,
        templateJson,
        updatedAt: Date.now(),
      });
      if (!upsert.ok) throw new Error(upsert.error || '保存到预设库失败。');

      const rollbackImport = async (): Promise<void> => {
        try {
          await bridge.runtime.services.settings.deleteTemplatePreset(finalName);
        } catch {
          // Best-effort cleanup; the original error is what the user sees.
        }
        if (!chatId) return;
        await bridge.runtime.services.settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          const current = profile.sections.chatTemplateOverrides;
          const map = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          if (previousOverride.overridden) map[chatId] = previousOverride.presetName;
          else delete map[chatId];
          profile.sections.chatTemplateOverrides = map;
        }).catch((): void => undefined);
      };

      if (chatId) {
        const writeResult = await bridge.runtime.services.settings.withWrite(draft => {
          const profile = draft.profiles[activeCode];
          if (!profile) return;
          const current = profile.sections.chatTemplateOverrides;
          const map = current && typeof current === 'object' && !Array.isArray(current)
            ? { ...(current as Record<string, unknown>) }
            : {};
          map[chatId] = finalName;
          profile.sections.chatTemplateOverrides = map;
        });
        if (!writeResult.ok) {
          await rollbackImport();
          throw new Error(writeResult.error || '保存当前聊天模板覆盖失败。');
        }
      }
      const applied = await applyLiveTemplateJson(templateJson);
      if (applied && !applied.ok) {
        await rollbackImport();
        throw new Error('导入的模板已保存到预设库，但应用到当前聊天失败，已回滚。');
      }
      message.value = null;
      toast.success(`模板已保存并切换为「${finalName}」。`, { muteable: false });
    });
  }

  function exportTemplate(scope: TemplateScope): void {
    const bridge = getUiBridge();
    if (!bridge) {
      const text = '无法解析当前模板。';
      message.value = { kind: 'error', text };
      toast.error(text);
      return;
    }
    if (scope === 'runtime') {
      const catalog = bridge.runtime.services.table.getCatalog();
      if (!catalog) {
        toast.error('无法解析当前生效模板。');
        return;
      }
      downloadJsonToHost_ACU(`TavernDB_template_runtime_${sanitizeFilename('current')}.json`, catalog);
      message.value = null;
      toast.success('当前生效模板已导出。');
      return;
    }
    const targetName = scope === 'global'
      ? selectedGlobalPreset.value
      : decodeChatPresetValue(selectedChatPreset.value).name;
    const snapshot = bridge.runtime.services.settings.getSnapshot();
    const rawJson = targetName
      ? snapshot.templatePresets[targetName]?.templateJson
      : bridge.runtime.services.settings.getActiveTemplateJson();
    if (!rawJson) {
      const text = '无法解析当前模板。';
      message.value = { kind: 'error', text };
      toast.error(text);
      return;
    }
    let payload: unknown = rawJson;
    try {
      payload = JSON.parse(rawJson);
    } catch {
      // Export as raw string if unparseable.
    }
    const safeName = sanitizeFilename(targetName || 'default');
    const filename = scope === 'global'
      ? `TavernDB_template_${safeName}.json`
      : `TavernDB_template_chat_${safeName}.json`;
    downloadJsonToHost_ACU(filename, payload);
    message.value = null;
    toast.success(scope === 'global' ? '全局模板已导出。' : '当前聊天模板已导出。');
  }

  refresh();

  return {
    busy,
    message,
    selectedGlobalPreset,
    selectedGlobalPresetValue,
    selectedChatPreset,
    selectedChatPresetLabel,
    isChatOverridden,
    chatPresetItems,
    chatArchiveItems,
    runtimeTemplateItem,
    runtimeDiffersFromLibrary,
    runtimeTemplateAvailable,
    chatSnapshotDiffersFromLibrary,
    refresh,
    selectGlobalPreset,
    selectChatPreset,
    followGlobalTemplate,
    restoreArchivedChatTemplate,
    importPresetForCurrentChat,
    exportTemplate,
  };
}
