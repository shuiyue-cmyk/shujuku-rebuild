/**
 * Per-chat template scope resolution and persistence.
 *
 * Precedence (all reads): chat_override -> preset_link -> character preset ->
 * global active preset -> global profile template -> default template.
 * Storage slots live in `TavernDB_ACU_ScopedConfig.template[isolationKey]`;
 * previous chat overrides are archived in `templateArchives[isolationKey]`
 * (max 8 per tag, deduped by content fingerprint).
 */

import { MAX_CHAT_TEMPLATE_ARCHIVES_PER_TAG } from '../../core/constants';
import {
  DEFAULT_TEMPLATE_PRESET,
  createDefaultTemplate,
} from '../../core/defaults/templates';
import type {
  TemplateChatScopeState,
  TemplateScopeMode,
} from '../../core/types/assistant';
import type { TableDatabase } from '../../core/types/table';
import { deepClone, isPlainObject, stableStringify } from '../../core/utils/json';
import { sha256Hex } from '../../core/utils/sha256';
import {
  getChatArray,
  getChatScopedConfigContainer,
  normalizeChatScopedConfigContainer,
  saveChatDebounced,
  setChatScopedConfigContainer,
} from '../../data/storage/chat-history';
import { readProfileSettings, readProfileTemplate } from '../../data/storage/config-storage';
import {
  getCurrentCharacterScopeKey,
  normalizeIsolationKey,
} from '../../data/storage/isolation-repo';
import { getActiveProfileCode } from '../../data/storage/profile-repo';
import {
  buildGuideDataFromTemplate,
  createTemplateSnapshot,
  normalizePresetSelectionName,
  type TemplatePresetService,
  type TemplateSnapshot,
} from './preset-service';

// ── Public contracts ────────────────────────────────────────────────────────

export type TemplateResolutionSource =
  | 'chat_override'
  | 'preset_link'
  | 'character_preset'
  | 'global_preset'
  | 'global_profile'
  | 'default';

export interface ResolvedActiveTemplate {
  template: TableDatabase;
  templateStr: string;
  presetName: string;
  presetDisplayName: string;
  source: TemplateResolutionSource;
  scopeMode: TemplateScopeMode;
  scopeState: TemplateChatScopeState | null;
  isolationKey: string;
}

export interface TemplateChatArchiveEntry extends TemplateChatScopeState {
  archiveKey: string;
  archivedAt: number;
}

export interface ChatTemplateScopeResolveContext {
  chat?: unknown[];
  isolationKey?: string;
  /** Explicit character-level preset; `null` disables the character layer. */
  characterPresetName?: string | null;
  /** Explicit active global preset; `null` disables the global-preset layer. */
  globalPresetName?: string | null;
  runtimeTemplate?: string | TableDatabase | null;
  characterScopeKey?: string;
}

export interface ChatTemplateScopeServiceOptions {
  presets?: TemplatePresetService;
  /** Global profile template source; defaults to the active profile template key. */
  getGlobalTemplate?: () => string | TableDatabase | null;
  getGlobalPresetName?: () => string;
  getCharacterPresetName?: (context: {
    chat: unknown[];
    isolationKey: string;
    characterScopeKey: string;
  }) => string | null | undefined;
  getCharacterScopeKey?: () => string;
  getRuntimeTemplate?: () => string | TableDatabase | null;
  getChatArray?: () => unknown[];
  getIsolationKey?: () => string;
  persistChat?: (chat: unknown[]) => void | Promise<void>;
  now?: () => number;
}

export type ChatScopeSelection =
  | {
      mode: 'chat_override';
      template: TableDatabase | string;
      presetName?: string;
      source?: string;
      guideData?: Record<string, unknown> | null;
      originGlobalName?: string;
      originGlobalRevision?: number;
      updatedAt?: number;
    }
  | {
      mode: 'preset_link';
      presetName?: string;
      source?: string;
      originGlobalName?: string;
      originGlobalRevision?: number;
      updatedAt?: number;
    }
  | { mode: 'inherit_global' };

export interface ChatScopeSwitchOptions {
  save?: boolean;
  reason?: string;
}

export interface DetachChatScopeOptions {
  save?: boolean;
  clearArchives?: boolean;
}

export interface TemplateExportScopeOptions extends ChatTemplateScopeResolveContext {
  selectedPresetName?: string;
  allowRuntimeFallback?: boolean;
}

export interface TemplateExportResolution {
  template: TableDatabase;
  templateStr: string;
  fromPresetName: string;
}

// ── Scope state normalization ───────────────────────────────────────────────

export function normalizeTemplateScopeMode(mode: unknown): TemplateScopeMode {
  if (mode === 'chat_override') return 'chat_override';
  if (mode === 'preset_link') return 'preset_link';
  return 'inherit_global';
}

export function normalizeScopeIsolationKey(isolationKey: unknown): string {
  return typeof isolationKey === 'string' ? isolationKey : String(isolationKey ?? '');
}

export function normalizeChatScopeState(
  raw: unknown,
  options: { isolationKey?: string } = {},
): TemplateChatScopeState | null {
  if (!isPlainObject(raw)) return null;
  const fallbackIsolationKey = normalizeScopeIsolationKey(options.isolationKey);
  const isolationKey = typeof raw.isolationKey === 'string'
    ? raw.isolationKey
    : fallbackIsolationKey;
  const templateSource = typeof raw.templateStr === 'string' && raw.templateStr.trim()
    ? raw.templateStr
    : raw.templateObj ?? raw.template;
  const snapshot = templateSource ? createTemplateSnapshot(templateSource) : null;
  const state: TemplateChatScopeState = {
    mode: normalizeTemplateScopeMode(raw.mode),
    isolationKey,
    presetName: normalizePresetSelectionName(raw.presetName),
    templateStr: snapshot?.templateStr ?? '',
    guideData: isPlainObject(raw.guideData) ? deepClone(raw.guideData) : null,
    originGlobalName: normalizePresetSelectionName(raw.originGlobalName),
    originGlobalRevision: Number.isFinite(raw.originGlobalRevision)
      ? Math.max(0, Math.trunc(Number(raw.originGlobalRevision)))
      : 0,
    updatedAt: Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : 0,
    source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : 'inherit',
  };
  if (typeof raw.reason === 'string' && raw.reason.trim()) state.reason = raw.reason.trim();
  return state;
}

export function computeScopeArchiveKey(state: TemplateChatScopeState): string {
  const raw = stableStringify({
    presetName: state.presetName || '',
    templateStr: state.templateStr || '',
    guideData: state.guideData ?? null,
  });
  return sha256Hex(raw);
}

function normalizeArchiveEntry(
  raw: unknown,
  isolationKey: string,
  now: () => number,
): TemplateChatArchiveEntry | null {
  const state = normalizeChatScopeState(raw, { isolationKey });
  if (!state || state.mode !== 'chat_override' || !state.templateStr) return null;
  const rawRecord = raw as Record<string, unknown>;
  const archiveKey = typeof rawRecord.archiveKey === 'string' && rawRecord.archiveKey.trim()
    ? rawRecord.archiveKey.trim()
    : computeScopeArchiveKey(state);
  if (!archiveKey) return null;
  return {
    ...state,
    isolationKey: state.isolationKey || isolationKey,
    mode: 'chat_override',
    archiveKey,
    archivedAt: Number.isFinite(rawRecord.archivedAt) ? Number(rawRecord.archivedAt) : now(),
  };
}

// ── Default environment providers ───────────────────────────────────────────

function readStoredProfileSettings(): Record<string, unknown> | null {
  try {
    const stored = readProfileSettings(getActiveProfileCode());
    return stored && isPlainObject(stored) ? (stored as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readDefaultGlobalTemplate(): string | null {
  try {
    const stored = readProfileTemplate(getActiveProfileCode());
    if (typeof stored === 'string' && stored.trim()) return stored;
  } catch {
    // Fall through to legacy settings mirror.
  }
  const settings = readStoredProfileSettings();
  const templateScope = settings && isPlainObject(settings.templateScope) ? settings.templateScope : null;
  const mirror = templateScope && typeof templateScope.templateStr === 'string' ? templateScope.templateStr : '';
  return mirror.trim() ? mirror : null;
}

function readDefaultGlobalPresetName(): string {
  const settings = readStoredProfileSettings();
  return settings && typeof settings.currentTemplatePresetName === 'string'
    ? normalizePresetSelectionName(settings.currentTemplatePresetName)
    : '';
}

function readDefaultCharacterPresetName(characterScopeKey: string): string {
  const settings = readStoredProfileSettings();
  const characterSettings = settings && isPlainObject(settings.characterSettings)
    ? settings.characterSettings
    : null;
  const entry = characterSettings && isPlainObject(characterSettings[characterScopeKey])
    ? characterSettings[characterScopeKey] as Record<string, unknown>
    : null;
  return entry && typeof entry.templatePresetName === 'string'
    ? normalizePresetSelectionName(entry.templatePresetName)
    : '';
}

function readDefaultIsolationKey(): string {
  const settings = readStoredProfileSettings();
  if (!settings || !settings.dataIsolationEnabled) return '';
  return normalizeIsolationKey(settings.dataIsolationCode);
}

// ── Chat template scope service ─────────────────────────────────────────────

export class ChatTemplateScopeService {
  private readonly presets: TemplatePresetService;
  private readonly options: ChatTemplateScopeServiceOptions;

  constructor(presets: TemplatePresetService, options: ChatTemplateScopeServiceOptions = {}) {
    this.presets = presets;
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private schedulePersist(chat: unknown[]): void {
    const persist: (target: unknown[]) => void | Promise<void> = this.options.persistChat
      ?? ((): void => {
        try {
          saveChatDebounced();
        } catch {
          // Host save availability is best-effort here; chat metadata is already authoritative.
        }
      });
    try {
      void Promise.resolve(persist(chat)).catch((): void => undefined);
    } catch {
      // Persistence failures must not corrupt the in-memory scope mutation.
    }
  }

  private resolveChat(context: ChatTemplateScopeResolveContext): unknown[] {
    if (context.chat) return context.chat;
    return this.options.getChatArray ? this.options.getChatArray() : getChatArray();
  }

  private resolveIsolationKey(context: ChatTemplateScopeResolveContext): string {
    if (context.isolationKey !== undefined) return normalizeScopeIsolationKey(context.isolationKey);
    if (this.options.getIsolationKey) return normalizeScopeIsolationKey(this.options.getIsolationKey());
    return readDefaultIsolationKey();
  }

  private defaultSnapshot(): TemplateSnapshot {
    const snapshot = createTemplateSnapshot(createDefaultTemplate(DEFAULT_TEMPLATE_PRESET));
    if (!snapshot) throw new Error('默认模板无法生成快照。');
    return snapshot;
  }

  private resolvePresetSnapshot(presetName: string): TemplateSnapshot | null {
    const template = this.presets.resolvePresetTemplate(presetName, { fallbackToDefault: false });
    if (!template) return null;
    return createTemplateSnapshot(template);
  }

  private resolveGlobalProfileSnapshot(): TemplateSnapshot | null {
    const source = this.options.getGlobalTemplate
      ? this.options.getGlobalTemplate()
      : readDefaultGlobalTemplate();
    if (source === null || source === undefined) return null;
    return createTemplateSnapshot(source);
  }

  private resolveGlobalPresetName(context: ChatTemplateScopeResolveContext): string {
    if (context.globalPresetName !== undefined) return normalizePresetSelectionName(context.globalPresetName);
    if (this.options.getGlobalPresetName) return normalizePresetSelectionName(this.options.getGlobalPresetName());
    return readDefaultGlobalPresetName();
  }

  private resolveCharacterPresetName(
    context: ChatTemplateScopeResolveContext,
    chat: unknown[],
    isolationKey: string,
    characterScopeKey: string,
  ): string {
    if (context.characterPresetName !== undefined) {
      return normalizePresetSelectionName(context.characterPresetName);
    }
    if (this.options.getCharacterPresetName) {
      return normalizePresetSelectionName(
        this.options.getCharacterPresetName({ chat, isolationKey, characterScopeKey }),
      );
    }
    return readDefaultCharacterPresetName(characterScopeKey);
  }

  // ── Read / resolve ────────────────────────────────────────────────────────

  /** Normalized raw scope slot for the isolation key, or null when absent. */
  getScopeState(
    chat: unknown[],
    isolationKey: string = this.resolveIsolationKey({}),
  ): TemplateChatScopeState | null {
    const normalizedKey = normalizeScopeIsolationKey(isolationKey);
    const container = getChatScopedConfigContainer(chat);
    if (!container || !isPlainObject(container.template)) return null;
    const rawSlot = container.template[normalizedKey];
    if (!rawSlot) return null;
    return normalizeChatScopeState(rawSlot, { isolationKey: normalizedKey });
  }

  /** Effective chat override (`chat_override` with valid snapshot only). */
  getEffectiveChatOverride(
    chat: unknown[],
    isolationKey: string = this.resolveIsolationKey({}),
  ): TemplateChatScopeState | null {
    const state = this.getScopeState(chat, isolationKey);
    if (!state) return null;
    if (state.mode === 'chat_override' && state.templateStr) return state;
    return null;
  }

  listArchives(
    chat: unknown[],
    isolationKey: string = this.resolveIsolationKey({}),
  ): TemplateChatArchiveEntry[] {
    const normalizedKey = normalizeScopeIsolationKey(isolationKey);
    const container = getChatScopedConfigContainer(chat);
    if (!container || !isPlainObject(container.templateArchives)) return [];
    const rawEntries = (container.templateArchives as Record<string, unknown>)[normalizedKey];
    if (!Array.isArray(rawEntries)) return [];
    return rawEntries
      .map((entry) => normalizeArchiveEntry(entry, normalizedKey, () => this.now()))
      .filter((entry): entry is TemplateChatArchiveEntry => entry !== null)
      .sort((left, right) => right.archivedAt - left.archivedAt);
  }

  resolveActiveTemplate(context: ChatTemplateScopeResolveContext = {}): ResolvedActiveTemplate {
    const chat = this.resolveChat(context);
    const isolationKey = this.resolveIsolationKey(context);
    const characterScopeKey = context.characterScopeKey
      ?? (this.options.getCharacterScopeKey ? this.options.getCharacterScopeKey() : getCurrentCharacterScopeKey());
    const scopeState = this.getScopeState(chat, isolationKey);

    // 1. Chat-level override: always owns preset-name resolution even when presetName is empty.
    if (scopeState?.mode === 'chat_override' && scopeState.templateStr) {
      const snapshot = createTemplateSnapshot(scopeState.templateStr);
      if (snapshot) {
        return {
          template: snapshot.templateObj,
          templateStr: snapshot.templateStr,
          presetName: scopeState.presetName,
          presetDisplayName: this.presets.describePresetName(scopeState.presetName),
          source: 'chat_override',
          scopeMode: 'chat_override',
          scopeState,
          isolationKey,
        };
      }
    }

    // 2. Lazy preset link: resolves the library preset (empty/missing falls back to default template).
    if (scopeState?.mode === 'preset_link') {
      const linkedName = scopeState.presetName;
      const snapshot = (linkedName ? this.resolvePresetSnapshot(linkedName) : null) ?? this.defaultSnapshot();
      return {
        template: snapshot.templateObj,
        templateStr: snapshot.templateStr,
        presetName: linkedName,
        presetDisplayName: this.presets.describePresetName(linkedName),
        source: 'preset_link',
        scopeMode: 'preset_link',
        scopeState,
        isolationKey,
      };
    }

    const inheritScopeState = scopeState?.mode === 'inherit_global' ? scopeState : null;

    // 3. Character-level preset.
    const characterPresetName = this.resolveCharacterPresetName(context, chat, isolationKey, characterScopeKey);
    if (characterPresetName) {
      const characterSnapshot = this.resolvePresetSnapshot(characterPresetName);
      if (characterSnapshot) {
        return {
          template: characterSnapshot.templateObj,
          templateStr: characterSnapshot.templateStr,
          presetName: characterPresetName,
          presetDisplayName: this.presets.describePresetName(characterPresetName),
          source: 'character_preset',
          scopeMode: 'inherit_global',
          scopeState: inheritScopeState,
          isolationKey,
        };
      }
    }

    // 4. Global active preset.
    const globalPresetName = this.resolveGlobalPresetName(context);
    if (globalPresetName) {
      const globalPresetSnapshot = this.resolvePresetSnapshot(globalPresetName);
      if (globalPresetSnapshot) {
        return {
          template: globalPresetSnapshot.templateObj,
          templateStr: globalPresetSnapshot.templateStr,
          presetName: globalPresetName,
          presetDisplayName: this.presets.describePresetName(globalPresetName),
          source: 'global_preset',
          scopeMode: 'inherit_global',
          scopeState: inheritScopeState,
          isolationKey,
        };
      }
    }

    // 5. Global profile template.
    const globalProfileSnapshot = this.resolveGlobalProfileSnapshot();
    if (globalProfileSnapshot) {
      return {
        template: globalProfileSnapshot.templateObj,
        templateStr: globalProfileSnapshot.templateStr,
        presetName: globalPresetName,
        presetDisplayName: this.presets.describePresetName(globalPresetName),
        source: 'global_profile',
        scopeMode: 'inherit_global',
        scopeState: inheritScopeState,
        isolationKey,
      };
    }

    // 6. Built-in default template.
    const defaultSnapshot = this.defaultSnapshot();
    return {
      template: defaultSnapshot.templateObj,
      templateStr: defaultSnapshot.templateStr,
      presetName: '',
      presetDisplayName: this.presets.describePresetName(''),
      source: 'default',
      scopeMode: 'inherit_global',
      scopeState: inheritScopeState,
      isolationKey,
    };
  }

  resolveActivePresetName(context: ChatTemplateScopeResolveContext = {}): string {
    return this.resolveActiveTemplate(context).presetName;
  }

  resolveTemplateForExport(
    scope: string,
    options: TemplateExportScopeOptions = {},
  ): TemplateExportResolution | null {
    if (scope === 'runtime') {
      const explicitSource = options.runtimeTemplate !== undefined
        ? options.runtimeTemplate
        : this.options.getRuntimeTemplate
          ? this.options.getRuntimeTemplate()
          : null;
      if (explicitSource !== null && explicitSource !== undefined) {
        const snapshot = createTemplateSnapshot(explicitSource);
        if (!snapshot) return null;
        const resolved = this.resolveActiveTemplate(options);
        return {
          template: snapshot.templateObj,
          templateStr: snapshot.templateStr,
          fromPresetName: resolved.presetName,
        };
      }
      const resolved = this.resolveActiveTemplate(options);
      return {
        template: resolved.template,
        templateStr: resolved.templateStr,
        fromPresetName: resolved.presetName,
      };
    }

    if (scope === 'chat') {
      const resolved = this.resolveActiveTemplate(options);
      return {
        template: resolved.template,
        templateStr: resolved.templateStr,
        fromPresetName: resolved.presetName,
      };
    }

    // Global export (legacy normalizes any non-chat/non-runtime scope to global).
    const selectedName = normalizePresetSelectionName(options.selectedPresetName);
    if (selectedName) {
      const snapshot = this.resolvePresetSnapshot(selectedName);
      if (snapshot) {
        return {
          template: snapshot.templateObj,
          templateStr: snapshot.templateStr,
          fromPresetName: selectedName,
        };
      }
      if (!options.allowRuntimeFallback) return null;
    }
    const globalSnapshot = this.resolveGlobalProfileSnapshot() ?? this.defaultSnapshot();
    return {
      template: globalSnapshot.templateObj,
      templateStr: globalSnapshot.templateStr,
      fromPresetName: normalizePresetSelectionName(this.resolveGlobalPresetName(options)),
    };
  }

  // ── Mutations ─────────────────────────────────────────────────────────────

  private readContainer(chat: unknown[]): Record<string, unknown> {
    return normalizeChatScopedConfigContainer(getChatScopedConfigContainer(chat));
  }

  private writeContainer(chat: unknown[], container: Record<string, unknown>, save: boolean): void {
    if (isPlainObject(container.template) && Object.keys(container.template).length === 0) {
      delete container.template;
    }
    if (isPlainObject(container.templateArchives) && Object.keys(container.templateArchives).length === 0) {
      delete container.templateArchives;
    }
    const hasPayload = Object.keys(container).some((key) => key !== 'version');
    setChatScopedConfigContainer(chat, hasPayload ? normalizeChatScopedConfigContainer(container) : null);
    if (save) this.schedulePersist(chat);
  }

  private readArchiveEntriesFromContainer(container: Record<string, unknown>, isolationKey: string): TemplateChatArchiveEntry[] {
    if (!isPlainObject(container.templateArchives)) return [];
    const rawEntries = (container.templateArchives as Record<string, unknown>)[isolationKey];
    if (!Array.isArray(rawEntries)) return [];
    return rawEntries
      .map((entry) => normalizeArchiveEntry(entry, isolationKey, () => this.now()))
      .filter((entry): entry is TemplateChatArchiveEntry => entry !== null);
  }

  private archivePreviousState(
    container: Record<string, unknown>,
    isolationKey: string,
    previous: TemplateChatScopeState | null,
    nextState: TemplateChatScopeState | null,
    reason: string,
  ): boolean {
    if (!previous || previous.mode !== 'chat_override' || !previous.templateStr) return false;
    const archiveKey = computeScopeArchiveKey(previous);
    if (!archiveKey) return false;
    if (nextState?.mode === 'chat_override' && nextState.templateStr
      && computeScopeArchiveKey(nextState) === archiveKey) {
      return false;
    }
    const archivedAt = this.now();
    const existing = this.readArchiveEntriesFromContainer(container, isolationKey)
      .filter((entry) => entry.archiveKey !== archiveKey);
    const archivedEntry: TemplateChatArchiveEntry = {
      ...previous,
      isolationKey: previous.isolationKey || isolationKey,
      mode: 'chat_override',
      archiveKey,
      archivedAt,
      updatedAt: previous.updatedAt || archivedAt,
      source: previous.source || (reason || 'inherit'),
    };
    const nextEntries = [archivedEntry, ...existing].slice(0, MAX_CHAT_TEMPLATE_ARCHIVES_PER_TAG);
    if (!isPlainObject(container.templateArchives)) container.templateArchives = {};
    (container.templateArchives as Record<string, unknown>)[isolationKey] = nextEntries;
    return true;
  }

  /** Primary scope switch command shared by all UI/API entry points. */
  switchChatScope(
    chat: unknown[],
    isolationKey: string,
    selection: ChatScopeSelection,
    options: ChatScopeSwitchOptions = {},
  ): TemplateChatScopeState | null {
    const normalizedKey = normalizeScopeIsolationKey(isolationKey);
    const save = options.save !== false;
    const reason = String(options.reason ?? '');

    if (selection.mode === 'inherit_global') {
      this.detachChatScopeInternal(chat, normalizedKey, { save, clearArchives: false });
      return null;
    }

    const container = this.readContainer(chat);
    const previous = this.readRawSlot(container, normalizedKey);
    let nextState: TemplateChatScopeState | null = null;

    if (selection.mode === 'preset_link') {
      nextState = {
        mode: 'preset_link',
        isolationKey: normalizedKey,
        presetName: normalizePresetSelectionName(selection.presetName),
        templateStr: '',
        guideData: null,
        originGlobalName: normalizePresetSelectionName(selection.originGlobalName),
        originGlobalRevision: Number.isFinite(selection.originGlobalRevision)
          ? Math.max(0, Math.trunc(Number(selection.originGlobalRevision)))
          : 0,
        updatedAt: Number.isFinite(selection.updatedAt) ? Number(selection.updatedAt) : this.now(),
        source: typeof selection.source === 'string' && selection.source.trim() ? selection.source.trim() : 'preset_link',
      };
    } else {
      const snapshot = createTemplateSnapshot(selection.template);
      if (!snapshot) return null;
      const presetName = normalizePresetSelectionName(selection.presetName);
      const guideData = selection.guideData !== undefined
        ? (isPlainObject(selection.guideData) ? deepClone(selection.guideData) : null)
        : buildGuideDataFromTemplate(snapshot.templateObj);
      nextState = {
        mode: 'chat_override',
        isolationKey: normalizedKey,
        presetName,
        templateStr: snapshot.templateStr,
        guideData,
        originGlobalName: normalizePresetSelectionName(selection.originGlobalName),
        originGlobalRevision: Number.isFinite(selection.originGlobalRevision)
          ? Math.max(0, Math.trunc(Number(selection.originGlobalRevision)))
          : 0,
        updatedAt: Number.isFinite(selection.updatedAt) ? Number(selection.updatedAt) : this.now(),
        source: typeof selection.source === 'string' && selection.source.trim() ? selection.source.trim() : 'ui',
      };
    }
    if (reason) nextState.reason = reason;

    this.archivePreviousState(container, normalizedKey, previous, nextState, reason);
    if (!isPlainObject(container.template)) container.template = {};
    (container.template as Record<string, unknown>)[normalizedKey] = nextState;
    this.writeContainer(chat, container, save);
    return nextState;
  }

  setChatOverride(
    chat: unknown[],
    isolationKey: string,
    input: Omit<Extract<ChatScopeSelection, { mode: 'chat_override' }>, 'mode'>,
    options: ChatScopeSwitchOptions = {},
  ): TemplateChatScopeState | null {
    return this.switchChatScope(chat, isolationKey, { ...input, mode: 'chat_override' }, options);
  }

  setPresetLink(
    chat: unknown[],
    isolationKey: string,
    presetName: string,
    input: Omit<Extract<ChatScopeSelection, { mode: 'preset_link' }>, 'mode' | 'presetName'> = {},
    options: ChatScopeSwitchOptions = {},
  ): TemplateChatScopeState | null {
    return this.switchChatScope(chat, isolationKey, { ...input, mode: 'preset_link', presetName }, options);
  }

  private readRawSlot(container: Record<string, unknown>, isolationKey: string): TemplateChatScopeState | null {
    if (!isPlainObject(container.template)) return null;
    const rawSlot = (container.template as Record<string, unknown>)[isolationKey];
    if (!rawSlot) return null;
    return normalizeChatScopeState(rawSlot, { isolationKey });
  }

  private detachChatScopeInternal(
    chat: unknown[],
    normalizedKey: string,
    options: { save: boolean; clearArchives: boolean },
  ): boolean {
    const container = this.readContainer(chat);
    let changed = false;
    const hadTemplateSlot = isPlainObject(container.template)
      && Object.prototype.hasOwnProperty.call(container.template, normalizedKey);
    if (hadTemplateSlot) {
      const previous = this.readRawSlot(container, normalizedKey);
      if (!options.clearArchives) {
        this.archivePreviousState(container, normalizedKey, previous, null, 'inherit_global');
      }
      delete (container.template as Record<string, unknown>)[normalizedKey];
      changed = true;
    }
    if (options.clearArchives && isPlainObject(container.templateArchives)
      && Object.prototype.hasOwnProperty.call(container.templateArchives, normalizedKey)) {
      delete (container.templateArchives as Record<string, unknown>)[normalizedKey];
      changed = true;
    }
    if (changed) this.writeContainer(chat, container, options.save);
    return changed;
  }

  /** Detaches the chat override so the chat inherits global scope; archives the previous override. */
  detachChatScope(
    chat: unknown[],
    isolationKey: string,
    options: DetachChatScopeOptions = {},
  ): boolean {
    return this.detachChatScopeInternal(chat, normalizeScopeIsolationKey(isolationKey), {
      save: options.save !== false,
      clearArchives: options.clearArchives === true,
    });
  }

  /**
   * Materializes a `preset_link` slot into a full `chat_override` snapshot.
   * No-op when the slot is absent or already a chat override.
   */
  materializePresetLink(chat: unknown[], isolationKey: string, options: ChatScopeSwitchOptions = {}): TemplateChatScopeState | null {
    const normalizedKey = normalizeScopeIsolationKey(isolationKey);
    const container = this.readContainer(chat);
    const rawState = this.readRawSlot(container, normalizedKey);
    if (!rawState) return null;
    if (rawState.mode === 'chat_override') return rawState.templateStr ? rawState : null;
    if (rawState.mode !== 'preset_link') return null;
    const linkedName = rawState.presetName;
    const snapshot = (linkedName ? this.resolvePresetSnapshot(linkedName) : null) ?? this.defaultSnapshot();
    return this.switchChatScope(
      chat,
      normalizedKey,
      {
        mode: 'chat_override',
        template: snapshot.templateObj,
        presetName: linkedName,
        source: rawState.source && rawState.source !== 'inherit' ? rawState.source : 'preset_link_materialized',
        originGlobalName: rawState.originGlobalName || linkedName,
        originGlobalRevision: rawState.originGlobalRevision,
        updatedAt: rawState.updatedAt || this.now(),
        guideData: buildGuideDataFromTemplate(snapshot.templateObj),
      },
      { save: options.save, reason: options.reason ?? 'materialize_preset_link' },
    );
  }

  /** Flips the chat back to inheriting the global template, archiving any current override. */
  followGlobalTemplate(chat: unknown[], isolationKey: string, options: DetachChatScopeOptions = {}): boolean {
    return this.detachChatScope(chat, isolationKey, options);
  }

  restoreArchive(
    chat: unknown[],
    isolationKey: string,
    archiveKey: string,
    options: ChatScopeSwitchOptions = {},
  ): TemplateChatScopeState | null {
    const normalizedKey = normalizeScopeIsolationKey(isolationKey);
    const node = String(archiveKey ?? '').trim();
    if (!node) return null;
    const entries = this.listArchives(chat, normalizedKey);
    const target = entries.find((entry) => entry.archiveKey === node);
    if (!target) return null;
    return this.switchChatScope(
      chat,
      normalizedKey,
      {
        mode: 'chat_override',
        template: target.templateStr,
        presetName: target.presetName,
        guideData: target.guideData,
        originGlobalName: target.originGlobalName,
        originGlobalRevision: target.originGlobalRevision,
        source: target.source || 'archive_restore',
        updatedAt: this.now(),
      },
      { save: options.save, reason: options.reason ?? 'restore_archive' },
    );
  }
}

export { buildGuideDataFromTemplate };
