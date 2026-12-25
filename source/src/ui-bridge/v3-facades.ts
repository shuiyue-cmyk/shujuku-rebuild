/**
 * ui-bridge/v3-facades.ts — Strongly typed facades adapting vnext core/domain
 * utilities and active runtime services for `presentation-v3/` and `presentation-v2/`.
 *
 * 100% backed by `vnext/core`, `vnext/domain`, and `ui-bridge/runtime-context`.
 * Zero legacy imports, zero `any`.
 */

import {
  parseDDLColumnComments,
  parseDDLColumnInfos,
  parseDDLColumnNames,
} from '../core/sql-ddl';
import type { TableSheet } from '../core/table-model';
import {
  fetchOpencodeGoUsage as fetchOpencodeGoUsageFromDomain,
  isOpencodeGoEndpoint,
  resolveOpencodeGoUsageUrl,
} from '../domain/ai/opencode-go-usage';
import {
  SAFETY_REVIEW_PROMPT,
  SCOPE_GUARD_PROMPT,
  resolveScopeGuardTarget,
} from '../domain/ai/scope-guard';
import {
  SCOPE_GUARD_TARGET_KEYS,
  type OpencodeGoUsage,
  type OpencodeGoUsageMeter,
  type ScopeGuardTarget,
} from '../domain/contracts';
import type {
  ChronicleRecallSettings,
  RecallEngineType,
  RecallMode,
  RecallProvider,
} from '../domain/m4-contracts';
import type { TokenSavingsSettings } from '../domain/m5-contracts';
import { normalizeTokenSavingsSettings } from '../domain/optimization/token-savings';
import {
  isLocalRecallActive,
  isRecallReplacingPlotTasks,
  isStandaloneRecallActive,
  normalizeRecallSettings,
} from '../domain/recall/recall-settings';
import { validateHttpEndpoint } from '../domain/settings/api-preset-manager';
import { getUiBridge, readSectionFromSettings } from './runtime-context';

// ─── Direct Core / Domain Re-exports ────────────────────────────────────────

export {
  parseDDLColumnNames,
  parseDDLColumnComments,
  parseDDLColumnInfos,
  SCOPE_GUARD_TARGET_KEYS,
  resolveScopeGuardTarget,
  SCOPE_GUARD_PROMPT,
  SAFETY_REVIEW_PROMPT,
  validateHttpEndpoint,
  isOpencodeGoEndpoint,
  resolveOpencodeGoUsageUrl,
  isLocalRecallActive,
  isRecallReplacingPlotTasks,
  isStandaloneRecallActive,
  normalizeRecallSettings,
};

export type {
  ScopeGuardTarget,
  OpencodeGoUsage,
  OpencodeGoUsageMeter,
  TokenSavingsSettings,
  ChronicleRecallSettings,
  RecallEngineType,
  RecallMode,
  RecallProvider,
};

// ─── Token Savings Facades ──────────────────────────────────────────────────

/**
 * Reads and normalizes token-savings settings from an explicit raw payload,
 * the bound `OptimizationDomainService`, or the active settings section.
 */
export function readTokenSavingsSettings(raw?: unknown): TokenSavingsSettings {
  if (raw !== undefined) {
    return normalizeTokenSavingsSettings(raw);
  }
  const bridge = getUiBridge();
  if (bridge) {
    return bridge.runtime.services.optimization.getTokenSavingsSettings();
  }
  return normalizeTokenSavingsSettings(readSectionFromSettings<unknown>('tokenSavings', undefined));
}

/**
 * Stops background chronicle auto-compression when the runtime is bound.
 */
export function stopChronicleAutoCompression(): void {
  getUiBridge()?.runtime.services.optimization.stopAutoCompression();
}

// ─── Decision Recall Facades ────────────────────────────────────────────────

export const DECISION_RECALL_TOTAL_TIMEOUT_MS = 90_000;

/**
 * Normalizes untrusted recall configuration into canonical `ChronicleRecallSettings`.
 */
export function normalizeDecisionRecallSettings(raw: unknown): ChronicleRecallSettings {
  return normalizeRecallSettings(raw);
}

/**
 * Returns `true` when standalone decision recall mode is active
 * (from explicit `raw` payload or the bound runtime).
 */
export function isDecisionRecallStandaloneActive(raw?: unknown): boolean {
  if (raw !== undefined) {
    return isStandaloneRecallActive(normalizeRecallSettings(raw));
  }
  const bridge = getUiBridge();
  if (bridge) {
    return bridge.runtime.services.recall.isStandaloneActive();
  }
  return isStandaloneRecallActive(
    normalizeRecallSettings(readSectionFromSettings<unknown>('decisionRecallSettings', undefined)),
  );
}

/**
 * Computes the total timeout budget in milliseconds for a decision recall run
 * scaled by the number of judge passes.
 */
export function resolveDecisionRecallTotalTimeoutMs(judgeRuns: number): number {
  const runs = Math.max(1, Math.floor(judgeRuns) || 1);
  return DECISION_RECALL_TOTAL_TIMEOUT_MS * runs;
}

// ─── OpenCode Go Usage Facades ──────────────────────────────────────────────

/**
 * Returns the strict HTTPS-only OpenCode Go usage endpoint URL, or `null` for non-Go URLs.
 */
export function opencodeGoUsageUrl(endpointUrl: unknown): string | null {
  return resolveOpencodeGoUsageUrl(endpointUrl);
}

/**
 * Fetches OpenCode Go subscription usage meters for UI display.
 * Throws descriptive errors for non-Go endpoints, HTTP 401/403, network/timeout
 * failures, or unrecognized response bodies (matching pre-rewrite UI behavior).
 *
 * Delegates to the single domain implementation
 * (`domain/ai/opencode-go-usage`) so parsing and error semantics cannot drift;
 * the domain returns `null` only for non-Go/unsafe URLs, which this facade
 * surfaces as the legacy `不是 OpenCode Go 端点` error its UI callers expect.
 */
export async function fetchOpencodeGoUsage(
  endpointUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<OpencodeGoUsage> {
  if (signal?.aborted) {
    throw new Error('查询已取消');
  }
  const usage = await fetchOpencodeGoUsageFromDomain(endpointUrl, apiKey, { signal });
  if (!usage) {
    throw new Error('不是 OpenCode Go 端点');
  }
  return usage;
}

// ─── Safe HTTP Endpoint Validation ──────────────────────────────────────────

/**
 * True only for IPv4 ranges that must never be endpoints even on a LAN:
 * cloud metadata link-local `169.254.0.0/16` (AWS/GCP IMDS), `0.0.0.0/8`
 * ("this network"), and multicast/reserved `224.0.0.0/4`+ (incl. broadcast).
 * Private LAN ranges (`10/8`, `172.16/12`, `192.168/16`) and loopback stay
 * ALLOWED — mirrors the Wave-6 `domain/ai/protocol-adapter` policy so
 * TauriTavern users can self-host relays on their own network
 * (e.g. `http://192.168.1.10:3000/v1`).
 */
function isBlockedIpv4Address(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a >= 224) return true;
  return false;
}

/**
 * Expands an IPv6 literal (with optional `::` compression and zone id) into
 * its eight 16-bit groups, or returns `null` when it is not a valid literal.
 */
function expandIpv6Groups(host: string): number[] | null {
  const bare = host.split('%')[0] ?? host;
  if (!bare.includes(':')) return null;
  const halves = bare.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':').map(group => Number.parseInt(group, 16));
    if (groups.some(group => !Number.isFinite(group) || group < 0 || group > 0xffff)) return null;
    return groups;
  };
  if (halves.length === 1) {
    const groups = parseHalf(halves[0] ?? '');
    return groups && groups.length === 8 ? groups : null;
  }
  const head = parseHalf(halves[0] ?? '');
  const tail = parseHalf(halves[1] ?? '');
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

/**
 * True for IPv6 addresses that must never be endpoints: unspecified `::`,
 * multicast `ff00::/8`, documentation `2001:db8::/32`, and NAT64
 * `64:ff9b::/96` embeddings of a blocked IPv4 host. Unique-local
 * `fc00::/7`, link-local `fe80::/10`, and loopback `::1` stay ALLOWED for
 * LAN/self-hosted relays (Wave-6 `protocol-adapter` parity).
 */
function isBlockedIpv6Address(host: string): boolean {
  const groups = expandIpv6Groups(host);
  if (!groups) return true;
  const [first = 0, second = 0] = groups;
  if (groups.every(group => group === 0)) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (first === 0x2001 && second === 0x0db8) return true;
  // NAT64 well-known prefix 64:ff9b::/96 embeds the target IPv4 in the last
  // 32 bits; apply the same blocked-IPv4 guard to the embedded host.
  if (
    first === 0x0064 && second === 0xff9b
    && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
  ) {
    const hi = groups[6] ?? 0;
    const lo = groups[7] ?? 0;
    const embedded = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedIpv4Address(embedded);
  }
  return false;
}

const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set(['metadata.google.internal']);

function normalizeMappedIpv6Host(host: string): string {
  const lower = host.toLowerCase();
  if (!lower.startsWith('::ffff:')) return lower;
  const suffix = lower.slice('::ffff:'.length);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(suffix)) {
    return suffix;
  }
  if (/^[0-9a-f:]+$/i.test(suffix) && suffix.includes(':')) {
    const groups = suffix.split(':').filter(Boolean);
    if (groups.length === 2) {
      const hi = Number.parseInt(groups[0] ?? '', 16);
      const lo = Number.parseInt(groups[1] ?? '', 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
    }
  }
  return suffix;
}

/**
 * Throws an `Error` if `endpoint` is empty, uses a non-HTTP(S) scheme,
 * contains backslashes, uses protocol-relative syntax, embeds URL
 * credentials, or targets a cloud metadata / reserved address.
 *
 * TauriTavern relaxation (Wave-6 `domain/ai/protocol-adapter` parity):
 * `http:` and `https:` are both allowed for every host class the user can
 * legitimately self-host — loopback (`localhost`, `127.0.0.1`, `::1`), LAN
 * private IPv4 (`192.168/16`, `10/8`, `172.16/12`), IPv6 unique-local /
 * link-local (`fc00::/7`, `fe80::/10`), mDNS/LAN names (`.local`, `.lan`),
 * public hostnames over plain `http://`, and same-origin relative paths
 * (`/path`, `./path`). Still blocked: dangerous schemes (`javascript:`,
 * `file:`, `data:`, `vbscript:`, `ftp:` ...), embedded URL credentials
 * (`user:pass@host` — stricter than the domain layer, kept here), cloud
 * metadata endpoints (`169.254.169.254`, `metadata.google.internal`), and
 * reserved ranges (`0.0.0.0/8`, multicast/reserved IPv4,
 * unspecified/multicast/documentation IPv6) — including IPv4-mapped and
 * NAT64-embedded spellings of them.
 */
export function assertSafeHttpEndpoint(endpoint: string): void {
  const raw = String(endpoint ?? '').trim();
  if (!raw) {
    throw new Error('Endpoint URL is empty.');
  }
  if (raw.includes('\\')) {
    throw new Error('Endpoint URL must not contain backslashes.');
  }
  if (raw.startsWith('//') || raw.startsWith('/\\')) {
    throw new Error('Protocol-relative URLs are not allowed.');
  }
  if (!/^https?:/i.test(raw)) {
    const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (schemeMatch) {
      throw new Error(`Unsupported endpoint protocol "${schemeMatch[1]}". Only http: and https: are allowed.`);
    }
    return;
  }

  const check = validateHttpEndpoint(raw);
  if (!check.valid) {
    throw new Error(check.reason ?? 'Endpoint URL is invalid.');
  }

  const url = new URL(raw);
  if (url.username || url.password) {
    throw new Error('Endpoint URL must not contain embedded credentials; put the key in the API key field.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error(`Cloud metadata endpoint "${host}" is not permitted.`);
  }

  const numericHost = normalizeMappedIpv6Host(host);
  if (isBlockedIpv4Address(numericHost)) {
    throw new Error(`Blocked metadata or reserved IP endpoint "${host}" is not permitted.`);
  }
  if (numericHost.includes(':') && isBlockedIpv6Address(numericHost)) {
    throw new Error(`Blocked metadata or reserved IP endpoint "${host}" is not permitted.`);
  }
}

// ─── Sheet Column Projection ────────────────────────────────────────────────

export interface SheetColumnProjectionItem {
  readonly sourceIndex: number;
  readonly physicalName: string;
  readonly header: string;
  readonly hidden: boolean;
}

export interface SheetColumnProjection {
  readonly columns: SheetColumnProjectionItem[];
  readonly visibleColumns: SheetColumnProjectionItem[];
  readonly hiddenPhysicalColumns: string[];
}

/**
 * Resolves physical-column visibility for a `TableSheet` without altering its
 * underlying schema or row indices. Consumers must use `sourceIndex` when reading row cells.
 */
export function getSheetColumnProjection(sheet: TableSheet): SheetColumnProjection {
  const firstRow = Array.isArray(sheet.content[0]) ? sheet.content[0] : [];
  const headers = firstRow.map(value => String(value ?? ''));
  const sourceData = (sheet.sourceData && typeof sheet.sourceData === 'object')
    ? sheet.sourceData
    : undefined;
  const ddl = String(sourceData?.ddl ?? '');
  const ddlColumns = ddl ? parseDDLColumnInfos(ddl) : [];

  const rawHidden = sourceData?.hiddenPhysicalColumns;
  if (rawHidden !== undefined && !Array.isArray(rawHidden)) {
    throw new Error('hiddenPhysicalColumns must be an array of physical column names.');
  }

  const hidden = (rawHidden ?? []).map(value => String(value ?? '').trim()).filter(Boolean);
  const hiddenCanonical = hidden.map(value => value.toLowerCase());
  if (new Set(hiddenCanonical).size !== hiddenCanonical.length) {
    throw new Error('hiddenPhysicalColumns contains case-insensitive duplicate columns.');
  }
  if (hiddenCanonical.includes('row_id')) {
    throw new Error('row_id cannot be hidden.');
  }

  const canMapByIndex = ddlColumns.length === headers.length;
  const physicalNames = canMapByIndex
    ? ddlColumns.map(column => column.sqlName)
    : headers;

  const knownCanonical = new Set<string>([
    ...physicalNames.map(name => name.toLowerCase()),
    ...(canMapByIndex ? [] : ddlColumns.map(column => column.sqlName.toLowerCase())),
  ]);
  const unknown = hidden.filter(name => !knownCanonical.has(name.toLowerCase()));
  if (unknown.length > 0) {
    throw new Error(`hiddenPhysicalColumns references unknown physical column(s): ${unknown.join(', ')}.`);
  }

  const hiddenSet = new Set(hiddenCanonical);
  const columns: SheetColumnProjectionItem[] = headers.map((header, sourceIndex) => {
    const physicalName = physicalNames[sourceIndex] ?? header;
    const ddlName = canMapByIndex ? '' : (ddlColumns[sourceIndex]?.sqlName ?? '');
    const isHidden = hiddenSet.has(physicalName.toLowerCase())
      || (ddlName.length > 0 && hiddenSet.has(ddlName.toLowerCase()))
      || (header.length > 0 && hiddenSet.has(header.toLowerCase()));
    return { sourceIndex, physicalName, header, hidden: isHidden };
  });

  return {
    columns,
    visibleColumns: columns.filter(col => !col.hidden),
    hiddenPhysicalColumns: hidden,
  };
}

// ─── Visualizer Source Revision Token ───────────────────────────────────────

let nextRevisionId = 1;
const revisionIdByCatalog = new WeakMap<object, number>();

function getCatalogRevisionId(catalog: unknown): number {
  if (!catalog || typeof catalog !== 'object') return 0;
  const existing = revisionIdByCatalog.get(catalog);
  if (existing !== undefined) return existing;
  nextRevisionId += 1;
  revisionIdByCatalog.set(catalog, nextRevisionId);
  return nextRevisionId;
}

/**
 * Returns a constant-time revision token uniquely identifying the current
 * visualizer data context (`chatId::isolationKey#catalogObjectId`).
 */
export function readVisualizerSourceRevision(): string {
  const bridge = getUiBridge();
  if (!bridge) {
    return '::#0';
  }
  const chatId = bridge.runtime.services.host.getChatId() ?? '';
  const isolationKey = bridge.runtime.services.settings.getActiveIsolationCode();
  const catalog = bridge.runtime.services.table.getSessionState().catalog;
  // Include the visualizer domain's mutation counter: catalog object identity
  // alone misses in-place mutations, which would leave consumers stale.
  const domainRevision = bridge.runtime.services.visualizer.getSourceRevision();
  return `${chatId}::${isolationKey}#${getCatalogRevisionId(catalog)}:v${domainRevision}`;
}
