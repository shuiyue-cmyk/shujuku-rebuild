/**
 * core/contracts.ts — Shared cross-layer interfaces and primitives for UnbirthDB vnext.
 *
 * Pure types and lightweight helper constructors only. Zero runtime side effects,
 * zero host globals, zero dependencies outside core.
 */

export type Result<T, E = Error> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export interface Disposable {
  dispose(): void | Promise<void>;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export const NOOP_LOGGER: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export interface Clock {
  now(): number;
}

export const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
};

export type EpochToken = number;

export interface CancellationToken {
  readonly isCancelled: boolean;
  readonly signal: AbortSignal;
  throwIfCancelled(): void;
}

// ─── SQLite Engine Contracts ────────────────────────────────────────────────

export type SqlCellValue = string | number | Uint8Array | null;

export interface ColumnInfo {
  readonly cid: number;
  readonly name: string;
  readonly type: string;
  readonly notnull: boolean;
  readonly defaultValue: string | null;
  readonly pk: number;
}

export interface QueryResult {
  readonly columns: readonly string[];
  readonly values: readonly (readonly SqlCellValue[])[];
}

export interface SqliteQueryOptions {
  readonly suppressErrorLog?: boolean;
  /**
   * Read-only gate: enforces single-statement validation AND SQLite `PRAGMA query_only = ON`
   * during execution so untrusted SQL cannot mutate database state.
   */
  readonly readOnly?: boolean;
}

export interface MutationResult {
  readonly changes: number;
  readonly lastInsertRowid?: number;
}

export interface BatchResult<T = void> {
  readonly totalChanges: number;
  readonly statementsExecuted: number;
  readonly finalizeResult?: T;
}

export interface ISqliteEngine extends Disposable {
  readonly isOpen: boolean;
  init(): Promise<void>;
  open(initialBytes?: Uint8Array): Promise<void>;
  exportBytes(): Uint8Array;
  query(sql: string, params?: readonly SqlCellValue[], options?: SqliteQueryOptions): QueryResult;
  run(sql: string, params?: readonly SqlCellValue[]): MutationResult;
  runBatch(statements: readonly string[]): BatchResult;
  transaction<T>(fn: () => T): T;
  getTableNames(includeInternal?: boolean): string[];
  getTableColumns(tableName: string): ColumnInfo[];
  tableExists(tableName: string): boolean;
  close(): void;
}

// ─── Host Gateway Contracts ─────────────────────────────────────────────────

export interface ChatMessageRecord {
  name?: string;
  role?: string;
  is_user?: boolean;
  is_system?: boolean;
  mes?: string;
  swipe_id?: number;
  swipes?: string[];
  extra?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface CharacterRecord {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly personality?: string;
  readonly scenario?: string;
  readonly firstMessage?: string;
  readonly raw: Record<string, unknown>;
}

export interface CharacterWorldbookBinding {
  readonly primary: string | null;
  readonly additional: readonly string[];
}

export interface WorldbookEntryRecord {
  uid: number | string;
  comment: string;
  content: string;
  keys: string[];
  secondaryKeys: string[];
  constant: boolean;
  enabled: boolean;
  selective: boolean;
  order: number;
  position: string | number;
  depth?: number;
  role?: string | number;
  preventRecursion?: boolean;
  excludeRecursion?: boolean;
  raw?: Record<string, unknown>;
}

export type HostEventListener = (...args: unknown[]) => void | Promise<void> | unknown;

export type HostEventPriority = 'normal' | 'first' | 'last';

export interface HostEventSubscribeOptions {
  readonly priority?: HostEventPriority;
}

export interface SaveChatOptions {
  /** If true, bypass coalescing window and flush immediately to host. */
  readonly immediate?: boolean;
}

export interface IHostGateway extends Disposable {
  isHostReady(): boolean;
  getChat(): ChatMessageRecord[];
  getChatLength(): number;
  getChatId(): string | null;
  getCharacterId(): string | null;
  getUserName(): string;
  getPersonaDescription(): string;
  getCurrentCharacter(): CharacterRecord | null;
  getExtensionSettings(): Record<string, unknown> | null;
  saveSettingsDebounced(): void;
  saveChat(options?: SaveChatOptions): Promise<boolean>;
  beginCoalescedSaveWindow(): () => Promise<void>;
  onPostChatSave(listener: (persisted: boolean) => void): () => void;
  setChatMessages(messages: readonly ChatMessageRecord[], options?: Record<string, unknown>): Promise<boolean>;
  deleteLastMessage(): Promise<boolean>;
  stopGeneration(): void;
  getRequestHeaders(): Record<string, string>;
  onHostEvent(
    eventName: string,
    listener: HostEventListener,
    options?: HostEventSubscribeOptions,
  ): () => void;
  emitHostEvent(eventName: string, ...args: unknown[]): void;
  // Worldbook bridge (optional / gracefully degraded when TavernHelper absent)
  isWorldbookAvailable(): boolean;
  listWorldbooks(): Promise<string[]>;
  resolveRawWorldbookName(targetName: string): Promise<string | null>;
  getCharacterWorldbookBinding(): Promise<CharacterWorldbookBinding>;
  getWorldbookEntries(bookName: string): Promise<WorldbookEntryRecord[]>;
  setWorldbookEntries(bookName: string, entries: readonly WorldbookEntryRecord[]): Promise<boolean>;
  createWorldbookEntries(bookName: string, entries: readonly Partial<WorldbookEntryRecord>[]): Promise<boolean>;
  deleteWorldbookEntries(bookName: string, uids: readonly (number | string)[]): Promise<boolean>;
  setExtensionPrompt?(key: string, value: string, position?: number, depth?: number): void;
  createWorldbook?(bookName: string, entries?: readonly Partial<WorldbookEntryRecord>[]): Promise<boolean>;
  bindWorldbookToCharacter?(bookName: string): Promise<boolean>;
  getChatMetadata?(): Record<string, unknown> | null;
  getCharacterAvatar?(): string | null;
  getTokenCountAsync?(text: string): Promise<number>;
  emitMessageUpdated?(messageIndex: number): void;
  getSendTextareaValue?(): string;
  setSendTextareaValue?(value: string): boolean;
  triggerSend?(): boolean;
  triggerRegenerate?(): boolean;
}
