/**
 * domain/ai/opencode-go-usage.ts — OpenCode Go endpoint detection and subscription
 * usage fetcher (rolling / weekly / monthly meters).
 *
 * Pure functions only. Enforces strict HTTPS-only usage URLs to prevent credential leaks.
 */

import type { OpencodeGoUsage, OpencodeGoUsageMeter } from '../contracts';

const DEFAULT_TIMEOUT_MS = 15_000;
const OPENCODE_GO_PATH_PATTERN = /\/(?:zen|inference)\/go(\/|$)/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Returns true if the URL targets `opencode.ai` (or subdomain) with a
 * `/zen/go/` or `/inference/go/` path prefix.
 */
export function isOpencodeGoEndpoint(endpointUrl: unknown): boolean {
  if (typeof endpointUrl !== 'string' || !endpointUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(endpointUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'opencode.ai' && !host.endsWith('.opencode.ai')) {
      return false;
    }
    return OPENCODE_GO_PATH_PATTERN.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Resolves the strict HTTPS-only OpenCode Go usage endpoint:
 * `https://opencode.ai/inference/go/v1/usage`.
 *
 * Rejects non-Go URLs, non-HTTPS schemes, non-canonical hosts, custom ports,
 * and embedded userinfo.
 */
export function resolveOpencodeGoUsageUrl(endpointUrl: unknown): string | null {
  if (!isOpencodeGoEndpoint(endpointUrl)) {
    return null;
  }
  try {
    const parsed = new URL(String(endpointUrl));
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname.toLowerCase() !== 'opencode.ai' ||
      parsed.port !== '' ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return null;
    }
    return `${parsed.origin}/inference/go/v1/usage`;
  } catch {
    return null;
  }
}

function parseMeter(raw: unknown): OpencodeGoUsageMeter | null {
  if (!isRecord(raw)) return null;

  const percent = Number(raw.percent);
  let resetsAt = NaN;
  if (typeof raw.resetsAt === 'number') {
    resetsAt = raw.resetsAt;
  } else if (typeof raw.resetsAt === 'string' && raw.resetsAt.trim().length > 0) {
    resetsAt = Date.parse(raw.resetsAt);
  }

  if (!Number.isFinite(percent) || !Number.isFinite(resetsAt)) {
    return null;
  }

  return {
    percent,
    limited: raw.status === 'rate-limited' || raw.limited === true,
    resetsAt,
  };
}

export interface FetchOpencodeGoUsageOptions {
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * Fetches OpenCode Go subscription usage meters (`rolling`, `weekly`, `monthly`).
 * Returns `null` for non-Go endpoints, unsafe URLs, HTTP errors (e.g. 401/403),
 * or unrecognizable response shapes.
 */
export async function fetchOpencodeGoUsage(
  endpointUrl: string,
  apiKey: string,
  options: FetchOpencodeGoUsageOptions = {},
): Promise<OpencodeGoUsage | null> {
  const usageUrl = resolveOpencodeGoUsageUrl(endpointUrl);
  if (!usageUrl) {
    return null;
  }

  const sanitizedKey = apiKey.replace(/[\r\n\0]+/g, '').trim();
  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => {
    controller.abort(options.signal?.reason);
  };

  if (options.signal?.aborted) {
    return null;
  }
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchImpl(usageUrl, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${sanitizedKey}`,
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      return null;
    }

    const body: unknown = await response.json().catch((): null => null);
    if (!isRecord(body) || !isRecord(body.usage)) {
      return null;
    }

    const rolling = parseMeter(body.usage.rolling);
    const weekly = parseMeter(body.usage.weekly);
    const monthly = parseMeter(body.usage.monthly);
    if (!rolling || !weekly || !monthly) {
      return null;
    }

    return { rolling, weekly, monthly };
  } catch {
    if (timedOut || options.signal?.aborted) {
      return null;
    }
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
