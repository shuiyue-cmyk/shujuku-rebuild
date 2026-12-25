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

function parseGoUsageMeter(raw: unknown): OpencodeGoUsageMeter | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const percent = Number(rec['percent']);
  const resetsAt = typeof rec['resetsAt'] === 'number'
    ? rec['resetsAt']
    : Date.parse(String(rec['resetsAt'] ?? ''));
  if (!Number.isFinite(percent) || !Number.isFinite(resetsAt)) return null;
  return {
    percent,
    limited: rec['status'] === 'rate-limited' || rec['limited'] === true,
    resetsAt,
  };
}

/**
 * Fetches OpenCode Go subscription usage meters for UI display.
 * Throws descriptive errors for non-Go endpoints, HTTP 401/403, network/timeout
 * failures, or unrecognized response bodies (matching pre-rewrite UI behavior).
 */
export async function fetchOpencodeGoUsage(
  endpointUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<OpencodeGoUsage> {
  const url = resolveOpencodeGoUsageUrl(endpointUrl);
  if (!url) {
    throw new Error('不是 OpenCode Go 端点');
  }
  const sanitizedKey = apiKey.replace(/[\r\n\0]+/g, '').trim();
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = (): void => {
    controller.abort(signal?.reason);
  };
  if (signal?.aborted) {
    throw new Error('查询已取消');
  }
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 15_000);
  try {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${sanitizedKey}`,
        Accept: 'application/json',
      },
    });
    if (response.status === 401) throw new Error('API 密钥无效');
    if (response.status === 403) throw new Error('这个密钥所在的账号没有订阅 OpenCode Go');
    if (!response.ok) throw new Error(`查询失败（HTTP ${response.status}）`);
    const body = (await response.json().catch((): null => null)) as Record<string, unknown> | null;
    const usage = body && typeof body === 'object' && body['usage'] && typeof body['usage'] === 'object'
      ? (body['usage'] as Record<string, unknown>)
      : null;
    const rolling = parseGoUsageMeter(usage?.['rolling']);
    const weekly = parseGoUsageMeter(usage?.['weekly']);
    const monthly = parseGoUsageMeter(usage?.['monthly']);
    if (!rolling || !weekly || !monthly) {
      throw new Error('返回格式无法识别，接口可能已变更');
    }
    return { rolling, weekly, monthly };
  } catch (err) {
    if (timedOut) {
      throw new Error('查询超时');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

// ─── Safe HTTP Endpoint Validation ──────────────────────────────────────────

function isDisallowedIpv4Address(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 0) return true;
  if (a >= 224) return true;
  return false;
}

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
 * Throws an `Error` if `endpoint` is empty, uses an unsafe scheme, contains
 * backslashes, uses protocol-relative syntax, uses non-loopback `http://`,
 * or targets private/link-local/multicast IPv4 addresses.
 * Same-origin relative paths (`/path`, `./path`) are allowed.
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
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';

  if (url.protocol === 'http:' && !isLoopback) {
    throw new Error('Plain http:// endpoints are only permitted for localhost.');
  }

  const numericHost = normalizeMappedIpv6Host(host);
  if (!isLoopback && isDisallowedIpv4Address(numericHost)) {
    throw new Error(`Private or reserved IP endpoint "${host}" is not permitted.`);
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
  return `${chatId}::${isolationKey}#${getCatalogRevisionId(catalog)}`;
}
