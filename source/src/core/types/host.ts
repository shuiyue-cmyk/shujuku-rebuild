/**
 * Host platform contracts shared by SillyTavern / TauriTavern adapters.
 *
 * Event keys and message field names mirror the live host ABI and persisted
 * legacy fields; property names must stay verbatim.
 */

import type { LegacyTableContainer, TableSheet } from './table';
import type { IsolationContainer } from './storage';

export type HostEnvironment = 'tauri-tavern' | 'silly-tavern' | 'unknown';

export type HostCapabilityBackend = 'passthrough' | 'mapped' | 'native' | 'missing';

export type HostListenerPlacement = 'on' | 'once' | 'first' | 'last';

/** Any host-emitted listener signature; method parameters are checked bivariantly. */
export type HostEventListener = (...args: never[]) => unknown;

export type WorldbookPosition =
  | 'before_character_definition'
  | 'after_character_definition'
  | 'before_example_messages'
  | 'after_example_messages'
  | 'before_author_note'
  | 'after_author_note'
  | 'at_depth_as_system'
  | 'at_depth_as_assistant'
  | 'at_depth_as_user';

export type WorldbookLogic = 'and_any' | 'and_all' | 'not_all' | 'not_any';

export type WorldbookEntryType = 'constant' | 'selective' | 'vectorized';

export type WorldbookOrigin = 'character' | 'chat' | 'global' | 'manual' | 'unknown';

export interface ChatMessage {
  name?: string;
  is_user?: boolean;
  is_system?: boolean;
  send_date?: string;
  mes?: string;
  swipes?: string[];
  swipe_id?: number;
  role?: 'system' | 'user' | 'assistant' | 'tool' | string;
  extra?: Record<string, unknown>;
  variables?: Record<string, unknown>;
  message_id?: string;

  /** Legacy per-tag table container; may be an object or a JSON string. */
  TavernDB_ACU_IsolatedData?: IsolationContainer | string;
  TavernDB_ACU_IndependentData?: Record<string, TableSheet>;
  TavernDB_ACU_Data?: LegacyTableContainer;
  TavernDB_ACU_SummaryData?: LegacyTableContainer;
  TavernDB_ACU_Identity?: string;
  TavernDB_ACU_LocalMessageAnchor?: unknown;
  TavernDB_ACU_ModifiedKeys?: string[];
  TavernDB_ACU_UpdateGroupKeys?: string[];
  _acu_local_template_base_state_seeded?: string;

  /** Chat-level containers mirrored on `chat[0]`. */
  TavernDB_ACU_ScopedConfig?: Record<string, unknown>;
  TavernDB_ACU_InternalSheetGuide?: Record<string, unknown>;
  TavernDB_ACU_TableHeaderGuide?: Record<string, unknown>;

  /** Continuation/plot material checkpoints that must roll back with table state. */
  _qrf_continuation_agent?: unknown;
  _qrf_from_planning?: boolean;
  _qrf_plot_round_id?: string;
  _qrf_plot_tasks?: Record<string, string>;

  [key: string]: unknown;
}

export interface WorldbookEntry {
  uid: number;
  display_index?: number;
  comment: string;
  name?: string;
  enabled: boolean;
  type: WorldbookEntryType;
  position: WorldbookPosition;
  depth: number | null;
  order: number;
  probability?: number;
  keys: string[];
  logic?: WorldbookLogic;
  filters?: string[];
  scan_depth?: 'same_as_global' | number;
  case_sensitive?: 'same_as_global' | boolean;
  match_whole_words?: 'same_as_global' | boolean;
  use_group_scoring?: 'same_as_global' | boolean;
  automation_id?: string | null;
  exclude_recursion?: boolean;
  prevent_recursion?: boolean;
  delay_until_recursion?: boolean | number;
  content: string;
  group?: string;
  group_prioritized?: boolean;
  group_weight?: number;
  sticky?: number | null;
  cooldown?: number | null;
  delay?: number | null;
  extra?: Record<string, unknown>;
}

export interface NativeWorldbookEntry {
  uid: number;
  key: string[];
  keysecondary?: string[];
  comment?: string;
  content?: string;
  constant?: boolean;
  selective?: boolean;
  selectiveLogic?: number;
  order?: number;
  position?: number;
  disable?: boolean;
  excludeRecursion?: boolean;
  preventRecursion?: boolean;
  delayUntilRecursion?: boolean | number;
  probability?: number;
  useProbability?: boolean;
  depth?: number;
  role?: number | null;
  group?: string;
  groupOverride?: boolean;
  groupWeight?: number;
  scanDepth?: number | null;
  caseSensitive?: boolean | null;
  matchWholeWords?: boolean | null;
  useGroupScoring?: boolean | null;
  automationId?: string;
  sticky?: number | null;
  cooldown?: number | null;
  delay?: number | null;
  displayIndex?: number;
  [key: string]: unknown;
}

export interface WorldbookMetadata {
  /** Host book name verbatim; host lookups are byte-exact. */
  name: string;
  origin: WorldbookOrigin;
  primary?: boolean;
  additional?: boolean;
  entryCount?: number;
  updatedAt?: number;
}

export interface HostCharacter {
  name?: string;
  avatar?: string;
  description?: string;
  data?: {
    name?: string;
    description?: string;
    extensions?: Record<string, unknown>;
    [key: string]: unknown;
  };
  extensions?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface HostGroup {
  id?: string;
  chats?: string[];
  [key: string]: unknown;
}

export interface HostWorldbookData {
  entries: Record<string, NativeWorldbookEntry | WorldbookEntry | Record<string, unknown>>;
  [key: string]: unknown;
}

export interface HostEventSource {
  on(event: string, listener: HostEventListener): unknown;
  once?(event: string, listener: HostEventListener): unknown;
  makeFirst?(event: string, listener: HostEventListener): unknown;
  makeLast?(event: string, listener: HostEventListener): unknown;
  removeListener?(event: string, listener: HostEventListener): unknown;
  off?(event: string, listener: HostEventListener): unknown;
  emit?(event: string, ...args: unknown[]): unknown;
  emitAndWait?(event: string, ...args: unknown[]): Promise<unknown>;
}

export interface HostEventTypes {
  CHAT_CHANGED?: string;
  CHAT_DELETED?: string;
  GROUP_CHAT_DELETED?: string;
  MESSAGE_SENT?: string;
  MESSAGE_RECEIVED?: string;
  MESSAGE_DELETED?: string;
  MESSAGE_SWIPED?: string;
  MESSAGE_UPDATED?: string;
  MESSAGE_EDITED?: string;
  MESSAGE_SWIPE_DELETED?: string;
  GENERATION_STARTED?: string;
  GENERATION_STOPPED?: string;
  GENERATION_ENDED?: string;
  GENERATION_AFTER_COMMANDS?: string;
  CHAT_COMPLETION_SETTINGS_READY?: string;
  GENERATE_AFTER_DATA?: string;
  MAIN_API_CHANGED?: string;
  GROUP_WRAPPER_STARTED?: string;
  GROUP_WRAPPER_FINISHED?: string;
  WORLDINFO_ENTRIES_LOADED?: string;
  APP_READY?: string;
  [eventName: string]: string | undefined;
}

export interface HostEventMap {
  CHAT_CHANGED: [chatFileName: string];
  CHAT_DELETED: [deletedChatName: unknown];
  GROUP_CHAT_DELETED: [deletedChatName?: unknown];
  MESSAGE_SENT: [messageId: number];
  MESSAGE_RECEIVED: [messageId: number];
  MESSAGE_DELETED: [messageId: number];
  MESSAGE_SWIPED: [messageId: number];
  MESSAGE_UPDATED: [messageId: number];
  MESSAGE_EDITED: [messageId: number];
  MESSAGE_SWIPE_DELETED: [payload: { messageId: number; swipeId?: number }];
  GENERATION_STARTED: [type: string, params: Record<string, unknown>, dryRun?: boolean];
  GENERATION_STOPPED: [];
  GENERATION_ENDED: [messageId?: number];
  GENERATION_AFTER_COMMANDS: [type: string, params: Record<string, unknown>, dryRun?: boolean];
  CHAT_COMPLETION_SETTINGS_READY: [payload: Record<string, unknown>];
  GENERATE_AFTER_DATA: [payload: Record<string, unknown>, dryRun?: boolean];
  MAIN_API_CHANGED: [payload: { apiId: string }];
  GROUP_WRAPPER_STARTED: [payload: { selected_group?: string; type?: string }];
  GROUP_WRAPPER_FINISHED: [payload: { selected_group?: string; type?: string }];
  WORLDINFO_ENTRIES_LOADED: [payload: Record<string, unknown>];
  APP_READY: [];
  MVU_ANALYSIS_STARTED: [payload?: Record<string, unknown>];
  MVU_ANALYSIS_ENDED: [payload?: Record<string, unknown>];
}

export type HostEventType = keyof HostEventMap;

export type HostEventHandler<K extends HostEventType> = (...args: HostEventMap[K]) => void;

export interface HostSlashCommandResult {
  pipe?: string;
  isError?: boolean;
  errorMessage?: string;
  interrupt?: boolean;
  [key: string]: unknown;
}

export interface HostCharacterCardFields {
  description?: string;
  [key: string]: unknown;
}

/** Live fields read from SillyTavern's `getContext()` snapshot. */
export interface HostContext {
  chat: ChatMessage[];
  characters?: HostCharacter[];
  groups?: HostGroup[];
  characterId?: string | number;
  this_chid?: string | number;
  groupId?: string | null;
  chatId?: string;
  getCurrentChatId?: () => string;
  chatMetadata?: Record<string, unknown>;
  updateChatMetadata?: (values: Record<string, unknown>, reset: boolean) => void;
  extensionSettings?: Record<string, unknown>;
  saveSettingsDebounced?: () => unknown;
  saveChat?: () => Promise<void>;
  setChatMessages?: (
    messages: ChatMessage[],
    options?: { refresh?: 'none' | 'affected' | 'all' | string },
  ) => Promise<void>;
  eventSource?: HostEventSource;
  eventTypes?: HostEventTypes;
  name1?: string;
  name2?: string;
  powerUserSettings?: { persona_description?: string; [key: string]: unknown };
  getRequestHeaders?: () => Record<string, string>;
  getWorldInfoNames?: () => string[] | Promise<string[]>;
  loadWorldInfo?: (bookName: string) => Promise<HostWorldbookData | null>;
  saveWorldInfo?: (bookName: string, data: HostWorldbookData, immediately?: boolean) => Promise<void>;
  executeSlashCommandsWithOptions?: (
    text: string,
    options?: Record<string, unknown>,
  ) => Promise<HostSlashCommandResult>;
  getCharacterCardFields?: () => HostCharacterCardFields;
  mainApi?: string;
  stopGeneration?: () => unknown;
  [key: string]: unknown;
}

export interface TavernHelperWorldbookBinding {
  primary: string | null;
  additional: string[];
}

export interface WorldbookContentReplacement {
  uid: string;
  original: string;
  replacement: string;
}

export interface TavernHelperChatMessageQueryOptions {
  role?: string;
  hide_state?: string;
  include_swipes?: boolean;
}

/**
 * Resolved legacy helper surface. Worldbook methods come from exactly one
 * backend group (passthrough/mapped/native); chat/slash/char methods resolve
 * per method. Missing methods stay absent rather than mixing backends.
 */
export interface TavernHelperCompat {
  getLorebookEntries?: (bookName: string) => Promise<WorldbookEntry[]>;
  setLorebookEntries?: (bookName: string, entries: Array<Partial<WorldbookEntry>>) => Promise<void>;
  createLorebookEntries?: (
    bookName: string,
    entries: Array<Partial<WorldbookEntry>>,
  ) => Promise<{ entries: WorldbookEntry[]; new_uids: number[] }>;
  deleteLorebookEntries?: (
    bookName: string,
    uids: number[],
  ) => Promise<{ entries: WorldbookEntry[]; delete_occurred: boolean }>;
  getLorebooks?: () => Promise<string[]>;
  getCharWorldbookNames?: (characterName?: string) => Promise<TavernHelperWorldbookBinding>;
  getCurrentCharPrimaryLorebook?: () => Promise<string | null>;
  getCharLorebooks?: (options?: {
    name?: string;
    type?: 'all' | 'primary' | 'additional';
  }) => Promise<TavernHelperWorldbookBinding>;
  replaceWorldbookContentsIfUnchanged?: (
    bookName: string,
    replacements: readonly WorldbookContentReplacement[],
  ) => Promise<void>;
  getChatMessages?: (
    range?: string | number,
    options?: TavernHelperChatMessageQueryOptions,
  ) => Promise<ChatMessage[]>;
  setChatMessages?: (
    messages: ChatMessage[],
    options?: { refresh?: 'none' | 'affected' | 'all' | string },
  ) => Promise<void>;
  getLastMessageId?: () => number;
  triggerSlash?: (command: string) => Promise<string>;
  getCharData?: (target?: string) => HostCharacter | null;
  generateRaw?: (options: Record<string, unknown>) => Promise<string>;
}

export interface TavernHelperCompatResolution {
  api: TavernHelperCompat;
  capabilities: Record<string, HostCapabilityBackend>;
}

/** Host abstraction consumed by all services; one implementation per host environment. */
export interface HostBridgeAdapter {
  readonly environment: HostEnvironment;
  /** Context snapshot has the fields required before init (eventSource/eventTypes/saveSettingsDebounced). */
  isContextReady(): boolean;
  waitForReady(timeoutMs?: number): Promise<boolean>;
  /** Re-reads the live context on every call; never returns a stale cached snapshot. */
  getContext(): HostContext | undefined;
  getHostWindow(): Window | undefined;
  getTavernHelper(): unknown;
  /** Subscribes using the best available event placement; returns an unsubscribe function, or null when unavailable. */
  on<K extends HostEventType>(
    event: K,
    listener: HostEventHandler<K>,
    placement?: HostListenerPlacement,
  ): (() => void) | null;
  emit(event: string, ...args: unknown[]): void;
  getCurrentChatId(): string;
  resolveTavernHelperCompat(): TavernHelperCompatResolution;
}
