/**
 * Managed worldbook entry classification and safe cleanup.
 *
 * Safety contract:
 * - Only entries owned by UnbirthDB in the active scope are ever removed:
 *   generated comment prefixes or exact `knownCustomEntryNames` entries.
 * - User-authored entries, entries of other isolation scopes and
 *   import-protected (`外部导入-`) entries are never deleted.
 * - Any read failure (including `LorebookReadError`) skips deletion entirely:
 *   a transient read error can never wipe a lorebook.
 */

import {
  AGENT_FINAL_GENERATION_GREENLIGHT_COMMENT,
  AGENT_WORLDBOOK_CONFIG_COMMENT,
  AGENT_WORLDBOOK_GREENLIGHT_PREFIX,
  AGENT_WORLDBOOK_SNAPSHOT_COMMENT,
  GENERATED_WORLDBOOK_COMMENT_PREFIXES,
  IMPORT_BATCH_PREFIX,
  WORLDBOOK_MEMORY_END_COMMENT,
  WORLDBOOK_MEMORY_START_COMMENT,
  WORLDBOOK_PERSONS_HEADER_COMMENT,
  WORLDBOOK_WRAPPER_END_COMMENT,
  WORLDBOOK_WRAPPER_START_COMMENT,
} from '../../core/constants';
import type { WorldbookEntry } from '../../core/types/host';
import { logError, logWarn } from '../../core/utils/logger';
import {
  classifyLorebookReadError,
  deleteWorldbookEntries,
  getWorldbookEntries,
} from '../../data/gateways/worldbook-gateway';

// ─── Store port ─────────────────────────────────────────────────────────────

export interface CleanupStore {
  readEntries(bookName: string): Promise<WorldbookEntry[]>;
  deleteEntries(bookName: string, predicate: (entry: WorldbookEntry, index: number) => boolean): Promise<WorldbookEntry[]>;
}

export function createGatewayCleanupStore(): CleanupStore {
  return {
    readEntries: getWorldbookEntries,
    deleteEntries: deleteWorldbookEntries,
  };
}

export interface CleanupScope {
  isolationPrefix?: string;
  isolationEnabled?: boolean;
  isImport?: boolean;
  knownCustomEntryNames?: readonly string[];
}

export interface CleanupDeleteResult {
  status: 'ok' | 'skipped' | 'failed';
  removed: number;
  reason?: string;
}

// ─── Classification ─────────────────────────────────────────────────────────

const EXTERNAL_MARKER_GLOBAL_PATTERN = /<!--\s*ACU_CUSTOM_TABLE_EXPORT_V1[\s\S]*?-->/g;
const ISOLATION_PREFIX_PATTERN = /^ACU-\[[^\]]+\]-/;

/** Structural entries removed by data-deletion cleanup / hard chat purge. */
export const STRUCTURAL_CLEANUP_BASE_COMMENTS: readonly string[] = [
  WORLDBOOK_WRAPPER_START_COMMENT,
  WORLDBOOK_WRAPPER_END_COMMENT,
  WORLDBOOK_PERSONS_HEADER_COMMENT,
  WORLDBOOK_MEMORY_START_COMMENT,
  WORLDBOOK_MEMORY_END_COMMENT,
];

const STRUCTURAL_BASE_SET = new Set(STRUCTURAL_CLEANUP_BASE_COMMENTS);

export interface ScopedCommentInfo {
  inScope: boolean;
  imported: boolean;
  /** Isolation/import/marker stripped comment. */
  base: string;
  /** Comment after isolation prefix strip (before marker/import strip). */
  scoped: string;
}

/**
 * Classifies a comment against the active scope. Other isolation scopes and
 * unprefixed entries under an isolation prefix are out of scope.
 */
export function classifyScopedComment(comment: unknown, scope: CleanupScope): ScopedCommentInfo {
  const raw = String(comment ?? '');
  const isolationPrefix = scope.isolationPrefix ?? '';
  let scoped = raw;
  if (ISOLATION_PREFIX_PATTERN.test(raw)) {
    if (!isolationPrefix || !raw.startsWith(isolationPrefix)) {
      return { inScope: false, imported: false, base: '', scoped: '' };
    }
    scoped = raw.slice(isolationPrefix.length);
  } else if (isolationPrefix) {
    return { inScope: false, imported: false, base: '', scoped: '' };
  }
  const stripped = scoped.replace(EXTERNAL_MARKER_GLOBAL_PATTERN, '').trim();
  const imported = stripped.startsWith(IMPORT_BATCH_PREFIX);
  const base = imported ? stripped.slice(IMPORT_BATCH_PREFIX.length) : stripped;
  return { inScope: true, imported, base, scoped: stripped };
}

function matchesGeneratedBasePrefix(base: string): boolean {
  return GENERATED_WORLDBOOK_COMMENT_PREFIXES.some((prefix) => base.startsWith(prefix));
}

function matchesKnownCustomName(rawComment: string, info: ScopedCommentInfo, known: ReadonlySet<string>): boolean {
  if (known.size === 0) return false;
  return known.has(rawComment)
    || known.has(info.scoped)
    || known.has(info.base)
    || known.has(`${IMPORT_BATCH_PREFIX}${info.base}`);
}

function isKnownCustomName(rawComment: string, info: ScopedCommentInfo, scope: CleanupScope): boolean {
  return matchesKnownCustomName(rawComment, info, new Set(scope.knownCustomEntryNames ?? []));
}

/** Entry is managed by the current scope (matching/generation ownership). */
export function isManagedEntry(entry: Pick<WorldbookEntry, 'comment'> | string, scope: CleanupScope): boolean {
  const raw = typeof entry === 'string' ? entry : String(entry?.comment ?? '');
  const info = classifyScopedComment(raw, scope);
  if (!info.inScope) return false;
  if (info.imported && scope.isImport !== true) return false;
  return matchesGeneratedBasePrefix(info.base) || isKnownCustomName(raw, info, scope);
}

/** Entry may be deleted by automatic stale cleanup (never import-protected). */
export function isCleanupEligibleEntry(entry: Pick<WorldbookEntry, 'comment'> | string, scope: CleanupScope): boolean {
  const raw = typeof entry === 'string' ? entry : String(entry?.comment ?? '');
  const info = classifyScopedComment(raw, scope);
  if (!info.inScope || info.imported) return false;
  return matchesGeneratedBasePrefix(info.base) || isKnownCustomName(raw, info, scope);
}

export function isImportProtectedComment(commentOrEntry: Pick<WorldbookEntry, 'comment'> | string, scope: CleanupScope): boolean {
  const raw = typeof commentOrEntry === 'string' ? commentOrEntry : String(commentOrEntry?.comment ?? '');
  const info = classifyScopedComment(raw, scope);
  return info.inScope && info.imported;
}

/** Normalizes an arbitrary comment: strips marker then one isolation prefix. */
export function normalizeInternalComment(comment: unknown): string {
  return String(comment ?? '')
    .replace(EXTERNAL_MARKER_GLOBAL_PATTERN, '')
    .trim()
    .replace(ISOLATION_PREFIX_PATTERN, '');
}

function entryCommentOrName(entry: { comment?: unknown; name?: unknown } | null | undefined): string {
  const comment = entry?.comment;
  if (comment !== null && comment !== undefined && String(comment) !== '') return String(comment);
  return String(entry?.name ?? '');
}

export function isExternalImportEntry(entry: { comment?: unknown; name?: unknown } | null | undefined): boolean {
  const raw = normalizeInternalComment(entryCommentOrName(entry));
  return raw.startsWith(IMPORT_BATCH_PREFIX);
}

/** Matches legacy `isDatabaseGeneratedLorebookEntry`: includes Agent state entries, excludes imports/greenlights. */
export function isDatabaseGeneratedEntry(entry: { comment?: unknown; name?: unknown } | null | undefined): boolean {
  if (isExternalImportEntry(entry)) return false;
  const comment = normalizeInternalComment(entryCommentOrName(entry));
  if (!comment || comment.startsWith(AGENT_WORLDBOOK_GREENLIGHT_PREFIX)) return false;
  if ([
    AGENT_WORLDBOOK_CONFIG_COMMENT,
    AGENT_WORLDBOOK_SNAPSHOT_COMMENT,
    AGENT_FINAL_GENERATION_GREENLIGHT_COMMENT,
  ].some((prefix) => comment.startsWith(prefix))) {
    return true;
  }
  return matchesGeneratedBasePrefix(comment);
}

export function findStaleEntries(
  entries: readonly WorldbookEntry[],
  scope: CleanupScope,
  desiredComments: ReadonlySet<string>,
): WorldbookEntry[] {
  return entries.filter((entry) => isCleanupEligibleEntry(entry, scope) && !desiredComments.has(entry.comment));
}

export function mergeKnownCustomEntryNames(
  previous: readonly string[] | null | undefined,
  generated: readonly string[],
  scope: Pick<CleanupScope, 'isolationPrefix' | 'isImport'>,
): string[] {
  const prev = Array.isArray(previous) ? previous : [];
  if (scope.isImport) return [...prev];
  const isolationPrefix = scope.isolationPrefix ?? '';
  const otherScopeNames = prev.filter((name) => (
    isolationPrefix ? !name.startsWith(isolationPrefix) : name.startsWith('ACU-')
  ));
  return [...new Set([...otherScopeNames, ...generated])];
}

// ─── Safe deletion ──────────────────────────────────────────────────────────

async function removeByDecision(
  bookName: string,
  decide: (entries: WorldbookEntry[]) => number[],
  store: CleanupStore,
  label: string,
): Promise<CleanupDeleteResult> {
  let entries: WorldbookEntry[];
  try {
    entries = await store.readEntries(bookName);
  } catch (error) {
    const code = error instanceof Error && 'code' in error
      ? String((error as { code?: unknown }).code ?? classifyLorebookReadError(error))
      : classifyLorebookReadError(error);
    logWarn(`[WorldbookCleanup] 读取世界书失败，跳过清理: ${label}`, { bookName, code });
    return { status: 'skipped', removed: 0, reason: code };
  }

  const targetUids = decide(entries);
  if (targetUids.length === 0) return { status: 'ok', removed: 0 };
  const uidSet = new Set(targetUids);
  try {
    await store.deleteEntries(bookName, (entry) => uidSet.has(entry.uid));
    return { status: 'ok', removed: targetUids.length };
  } catch (error) {
    logError(`[WorldbookCleanup] 删除世界书条目失败: ${label}`, error);
    return {
      status: 'failed',
      removed: 0,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface DeleteStaleOptions {
  scope: CleanupScope;
  desiredComments: Iterable<string>;
  store?: CleanupStore;
}

/** Deletes managed entries in scope that are not part of `desiredComments`. */
export async function deleteStaleEntries(bookName: string, options: DeleteStaleOptions): Promise<CleanupDeleteResult> {
  const store = options.store ?? createGatewayCleanupStore();
  const desired = options.desiredComments instanceof Set
    ? options.desiredComments as ReadonlySet<string>
    : new Set(options.desiredComments);
  return removeByDecision(
    bookName,
    (entries) => findStaleEntries(entries, options.scope, desired).map((entry) => entry.uid),
    store,
    'stale',
  );
}

export interface DeleteAllGeneratedOptions {
  scope: CleanupScope;
  store?: CleanupStore;
}

/** Explicit cleanup of every generated entry in the active scope (imports/user entries preserved). */
export async function deleteAllGeneratedEntries(
  bookName: string,
  options: DeleteAllGeneratedOptions,
): Promise<CleanupDeleteResult> {
  const store = options.store ?? createGatewayCleanupStore();
  const scope = options.scope;
  if (scope.isolationEnabled === true && !scope.isolationPrefix) {
    return { status: 'skipped', removed: 0, reason: 'missing_isolation_prefix' };
  }
  return removeByDecision(
    bookName,
    (entries) => entries.filter((entry) => isCleanupEligibleEntry(entry, scope)).map((entry) => entry.uid),
    store,
    'all-generated',
  );
}

/** Removes current-scope Wrapper/PersonsHeader/Memory entries after chat data deletion. */
export async function cleanupEntriesAfterDataDeletion(
  bookName: string,
  options: DeleteAllGeneratedOptions,
): Promise<CleanupDeleteResult> {
  const store = options.store ?? createGatewayCleanupStore();
  const scope = options.scope;
  return removeByDecision(
    bookName,
    (entries) => entries
      .filter((entry) => {
        const info = classifyScopedComment(entry.comment, scope);
        return info.inScope && !info.imported && STRUCTURAL_BASE_SET.has(info.base);
      })
      .map((entry) => entry.uid),
    store,
    'structural',
  );
}

/** Hard purge: removes structural entries across every isolation prefix (imports preserved). */
export async function purgeStructuralEntriesAcrossScopes(
  bookName: string,
  store: CleanupStore = createGatewayCleanupStore(),
): Promise<CleanupDeleteResult> {
  return removeByDecision(
    bookName,
    (entries) => entries
      .filter((entry) => {
        const raw = String(entry.comment ?? '');
        if (raw.startsWith(IMPORT_BATCH_PREFIX)) return false;
        const stripped = raw.replace(ISOLATION_PREFIX_PATTERN, '');
        if (stripped.startsWith(IMPORT_BATCH_PREFIX)) return false;
        return STRUCTURAL_BASE_SET.has(stripped.trim());
      })
      .map((entry) => entry.uid),
    store,
    'structural-all-scopes',
  );
}
