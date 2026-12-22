/**
 * Host runtime state gateway.
 *
 * Exposes the live extension-settings namespace, host save callback, main API
 * type, prompt manager preset state, and a read-only context snapshot for
 * diagnostics. All reads re-scope through the injectable context getter and
 * degrade to safe defaults when the host or fields are absent.
 */

import { CHAT_IDENTITY_FALLBACK } from '../../core/constants';
import type { HostContext } from '../../core/types/host';
import { logWarn } from '../../core/utils/logger';

export type HostContextGetter = () => HostContext | undefined;

export interface HostPromptManagerState {
  available: boolean;
  apiId: string;
  presetName: string;
  presetNames: string[];
}

export interface HostContextSnapshot {
  available: boolean;
  chatId: string;
  chatLength: number;
  mainApi: string;
  presetName: string;
  promptManagerAvailable: boolean;
  characterId: string | null;
  characterName: string;
  userName: string;
  personaDescription: string;
  isGenerating: boolean;
  extensionSettingsAvailable: boolean;
  chatMetadataAvailable: boolean;
  eventSourceAvailable: boolean;
}

export interface HostStateGateway {
  /** Live `extensionSettings` reference for in-place reads/writes, or undefined when unavailable. */
  getExtensionSettings(): Record<string, unknown> | undefined;
  /** Invokes `saveSettingsDebounced`; false when unavailable, returns false, or throws. `undefined` counts as saved. */
  saveExtensionSettingsDebounced(): boolean;
  getMainApiType(): string;
  getHostPromptManagerState(): HostPromptManagerState;
  getPresetName(): string;
  getHostContextSnapshot(): HostContextSnapshot;
}

interface PresetManagerLike {
  apiId?: unknown;
  getSelectedPresetName?: () => unknown;
  getSelectedPreset?: () => unknown;
  getAllPresets?: () => unknown;
  getPresetList?: () => unknown;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownRecord) : undefined;
}

function defaultHostContextGetter(): HostContext | undefined {
  try {
    return (globalThis as { SillyTavern?: { getContext?: () => HostContext | undefined } })
      .SillyTavern?.getContext?.();
  } catch {
    return undefined;
  }
}

function readContext(getContext: HostContextGetter): HostContext | undefined {
  try {
    const context = getContext();
    return context && typeof context === 'object' && !Array.isArray(context) ? context : undefined;
  } catch {
    return undefined;
  }
}

function readMainApi(context: HostContext): string {
  return typeof context.mainApi === 'string' ? context.mainApi.trim() : '';
}

function normalizeChatId(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return '';
  const id = value.trim();
  if (!id) return '';
  const lower = id.toLowerCase();
  return lower === 'null' || lower === 'undefined' ? '' : id;
}

function resolveChatId(context: HostContext): string {
  const hasGetter = typeof context.getCurrentChatId === 'function';
  const hasChatIdProperty = Object.prototype.hasOwnProperty.call(context, 'chatId');
  if (!hasGetter && !hasChatIdProperty) return CHAT_IDENTITY_FALLBACK;
  if (typeof context.getCurrentChatId === 'function') {
    try {
      const viaGetter = normalizeChatId(context.getCurrentChatId());
      if (viaGetter) return viaGetter;
    } catch {
      // Fall through to the chatId property.
    }
  }
  return normalizeChatId(context.chatId);
}

function normalizeCharacterId(value: unknown): string | null {
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const normalized = String(value).trim();
  if (!normalized) return null;
  const lower = normalized.toLowerCase();
  return lower === 'null' || lower === 'undefined' ? null : normalized;
}

function readCharacterId(context: HostContext): string | null {
  return normalizeCharacterId(context.characterId) ?? normalizeCharacterId(context.this_chid);
}

function readCharacterName(context: HostContext): string {
  const characterId = readCharacterId(context);
  let character: UnknownRecord | undefined;
  if (characterId !== null && Array.isArray(context.characters)) {
    const index = Number(characterId);
    if (Number.isInteger(index) && index >= 0) {
      character = asRecord(context.characters[index]);
    }
  }
  const directName = character?.name;
  if (typeof directName === 'string' && directName.trim()) return directName;
  const cardName = asRecord(character?.data)?.name;
  if (typeof cardName === 'string' && cardName.trim()) return cardName;
  return typeof context.name2 === 'string' ? context.name2 : '';
}

function readUserName(context: HostContext): string {
  const userName = context.name1;
  return typeof userName === 'string' && userName.trim() ? userName : '用户';
}

function readPersonaDescription(context: HostContext): string {
  const description = context.powerUserSettings?.persona_description;
  return typeof description === 'string' ? description : '';
}

function readIsGenerating(context: HostContext): boolean {
  const flag = (context as HostContext & { isGenerating?: unknown }).isGenerating;
  if (typeof flag === 'function') {
    try {
      return Boolean((flag as () => unknown).call(context));
    } catch {
      return false;
    }
  }
  if (typeof flag === 'boolean') return flag;
  const documentLike = (globalThis as {
    document?: { body?: { dataset?: Record<string, string | undefined> } };
  }).document;
  return documentLike?.body?.dataset?.generating === 'true';
}

function readPresetManager(context: HostContext): PresetManagerLike | undefined {
  const getter = (context as HostContext & { getPresetManager?: unknown }).getPresetManager;
  if (typeof getter !== 'function') return undefined;
  try {
    const manager = (getter as () => unknown).call(context);
    return asRecord(manager) as PresetManagerLike | undefined;
  } catch (error) {
    logWarn('[HostStateGateway] getPresetManager 调用失败:', error);
    return undefined;
  }
}

function readPresetName(manager: PresetManagerLike | undefined): string {
  if (!manager) return '';
  if (typeof manager.getSelectedPresetName === 'function') {
    try {
      const value = manager.getSelectedPresetName.call(manager);
      if (typeof value === 'string' && value.trim()) return value;
    } catch (error) {
      logWarn('[HostStateGateway] 读取预设名称失败:', error);
    }
  }
  if (typeof manager.getSelectedPreset === 'function') {
    try {
      const value = manager.getSelectedPreset.call(manager);
      if (typeof value === 'string' && value.trim()) return value;
    } catch (error) {
      logWarn('[HostStateGateway] 读取预设值失败:', error);
    }
  }
  return '';
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function collectPresetNames(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return uniqueStrings(raw.filter((name): name is string => typeof name === 'string' && name.trim() !== ''));
  }
  const record = asRecord(raw);
  if (!record) return [];
  return uniqueStrings(Object.keys(record).filter(name => name.trim() !== ''));
}

function readPresetNames(manager: PresetManagerLike | undefined): string[] {
  if (!manager) return [];
  if (typeof manager.getAllPresets === 'function') {
    try {
      const names = collectPresetNames(manager.getAllPresets.call(manager));
      if (names.length) return names;
    } catch (error) {
      logWarn('[HostStateGateway] getAllPresets 调用失败:', error);
    }
  }
  if (typeof manager.getPresetList === 'function') {
    try {
      const list = asRecord(manager.getPresetList.call(manager));
      return collectPresetNames(list?.preset_names);
    } catch (error) {
      logWarn('[HostStateGateway] getPresetList 调用失败:', error);
    }
  }
  return [];
}

function buildPromptManagerState(context: HostContext): HostPromptManagerState {
  const manager = readPresetManager(context);
  const managerApiId = typeof manager?.apiId === 'string' && manager.apiId.trim() ? manager.apiId.trim() : '';
  return {
    available: !!manager,
    apiId: managerApiId || readMainApi(context),
    presetName: readPresetName(manager),
    presetNames: readPresetNames(manager),
  };
}

function createEmptySnapshot(): HostContextSnapshot {
  return {
    available: false,
    chatId: '',
    chatLength: 0,
    mainApi: '',
    presetName: '',
    promptManagerAvailable: false,
    characterId: null,
    characterName: '',
    userName: '',
    personaDescription: '',
    isGenerating: false,
    extensionSettingsAvailable: false,
    chatMetadataAvailable: false,
    eventSourceAvailable: false,
  };
}

function buildContextSnapshot(context: HostContext): HostContextSnapshot {
  const presetManager = readPresetManager(context);
  return {
    available: true,
    chatId: resolveChatId(context),
    chatLength: Array.isArray(context.chat) ? context.chat.length : 0,
    mainApi: readMainApi(context),
    presetName: readPresetName(presetManager),
    promptManagerAvailable: !!presetManager,
    characterId: readCharacterId(context),
    characterName: readCharacterName(context),
    userName: readUserName(context),
    personaDescription: readPersonaDescription(context),
    isGenerating: readIsGenerating(context),
    extensionSettingsAvailable: asRecord(context.extensionSettings) !== undefined,
    chatMetadataAvailable: asRecord(context.chatMetadata) !== undefined,
    eventSourceAvailable: !!context.eventSource && typeof context.eventSource === 'object',
  };
}

export function createHostStateGateway(getContext: HostContextGetter = defaultHostContextGetter): HostStateGateway {
  const read = (): HostContext | undefined => readContext(getContext);

  return {
    getExtensionSettings(): Record<string, unknown> | undefined {
      const context = read();
      return context ? asRecord(context.extensionSettings) : undefined;
    },

    saveExtensionSettingsDebounced(): boolean {
      const context = read();
      if (!context || typeof context.saveSettingsDebounced !== 'function') return false;
      try {
        const result: unknown = context.saveSettingsDebounced();
        return result !== false;
      } catch (error) {
        logWarn('[HostStateGateway] saveSettingsDebounced 调用失败:', error);
        return false;
      }
    },

    getMainApiType(): string {
      const context = read();
      return context ? readMainApi(context) : '';
    },

    getHostPromptManagerState(): HostPromptManagerState {
      const context = read();
      return context
        ? buildPromptManagerState(context)
        : { available: false, apiId: '', presetName: '', presetNames: [] };
    },

    getPresetName(): string {
      const context = read();
      return context ? readPresetName(readPresetManager(context)) : '';
    },

    getHostContextSnapshot(): HostContextSnapshot {
      const context = read();
      return context ? buildContextSnapshot(context) : createEmptySnapshot();
    },
  };
}

const defaultHostStateGateway = createHostStateGateway();

export function getExtensionSettings(): Record<string, unknown> | undefined {
  return defaultHostStateGateway.getExtensionSettings();
}

export function saveExtensionSettingsDebounced(): boolean {
  return defaultHostStateGateway.saveExtensionSettingsDebounced();
}

export function getMainApiType(): string {
  return defaultHostStateGateway.getMainApiType();
}

export function getHostPromptManagerState(): HostPromptManagerState {
  return defaultHostStateGateway.getHostPromptManagerState();
}

export function getPresetName(): string {
  return defaultHostStateGateway.getPresetName();
}

export function getHostContextSnapshot(): HostContextSnapshot {
  return defaultHostStateGateway.getHostContextSnapshot();
}
