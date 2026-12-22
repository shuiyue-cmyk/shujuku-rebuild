/**
 * Host file gateway for worldbook JSON exports and auxiliary data files.
 *
 * Host backend uses SillyTavern's same-origin file API:
 * - write:  POST /api/files/upload  { name, data: base64 }
 * - read:   GET  /user/files/<encoded path>?t=<timestamp>
 * - delete: POST /api/files/delete  { path } (known path conventions + 404 probe)
 *
 * When the host file endpoints are absent (no `fetch`, HTTP 404/405/501, or a
 * transport-level rejection) the gateway degrades to an in-memory fallback
 * store for the current session and reports `backend: 'fallback'`. None of the
 * exported functions throw; failures are returned as structured results.
 */

export type HostFileBackend = 'host' | 'fallback';

export interface HostFileRequestOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface HostFileUploadResult {
  ok: boolean;
  path: string;
  backend?: HostFileBackend;
  status?: number;
  aborted?: boolean;
  error?: string;
}

export interface HostFileFetchResult {
  ok: boolean;
  /** True only when `text` holds the file content. `ok: true, found: false` proves absence. */
  found: boolean;
  path: string;
  text?: string;
  backend?: HostFileBackend;
  status?: number;
  aborted?: boolean;
  error?: string;
}

export interface HostFileDeleteResult {
  ok: boolean;
  path: string;
  backend?: HostFileBackend;
  missing?: boolean;
  status?: number;
  aborted?: boolean;
  error?: string;
}

/** Statuses treated as "host file endpoint is absent/unsupported" rather than a real failure. */
const ENDPOINT_ABSENT_STATUSES = new Set([404, 405, 501]);

/** Session-local fallback storage used only when the host file endpoints are unavailable. */
const fallbackFiles = new Map<string, string>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getErrorText(error: unknown): string {
  if (isRecord(error) && typeof error.message === 'string' && error.message) return error.message;
  return String(error ?? '未知错误');
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return isRecord(error) && error.name === 'AbortError';
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function getFetch(): FetchLike | null {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  return typeof candidate === 'function' ? (candidate as FetchLike) : null;
}

function getHostContextRecord(): Record<string, unknown> | null {
  try {
    const host = (globalThis as { SillyTavern?: unknown }).SillyTavern;
    if (!isRecord(host) || typeof host.getContext !== 'function') return null;
    const context = (host.getContext as () => unknown).call(host);
    return isRecord(context) ? context : null;
  } catch {
    return null;
  }
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function buildRequestHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  const context = getHostContextRecord();
  if (context && typeof context.getRequestHeaders === 'function') {
    try {
      const provided = (context.getRequestHeaders as () => unknown).call(context);
      if (isRecord(provided)) {
        for (const [key, value] of Object.entries(provided)) {
          if (typeof value === 'string') headers[key] = value;
        }
      }
    } catch {
      // Fall back to default headers when the host header hook fails.
    }
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value !== 'string') continue;
      const lower = key.toLowerCase();
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === lower) delete headers[existing];
      }
      headers[key] = value;
    }
  }
  if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json';
  return headers;
}

/** Validates a relative host file path and strips leading/duplicate slashes. Throws on unsafe input. */
export function normalizeHostFilePath(input: unknown): string {
  if (typeof input !== 'string') throw new Error('文件路径必须是字符串。');
  const trimmed = input.trim();
  if (!trimmed) throw new Error('文件路径不能为空。');
  if (trimmed.includes('\\') || trimmed.includes('\0')) {
    throw new Error('文件路径不能包含反斜杠或空字符。');
  }
  const segments = trimmed.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) throw new Error('文件路径不能为空。');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error('文件路径不能包含 . 或 .. 路径段。');
  }
  return segments.join('/');
}

function encodeHostFilePath(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function buildHostFileReadUrl(path: string): string {
  return `/user/files/${encodeHostFilePath(path)}?t=${Date.now()}`;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes: Uint8Array): string {
  let output = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const hasSecond = index + 1 < bytes.length;
    const second = hasSecond ? bytes[index + 1] : 0;
    const hasThird = index + 2 < bytes.length;
    const third = hasThird ? bytes[index + 2] : 0;
    output += BASE64_ALPHABET[first >> 2];
    output += BASE64_ALPHABET[((first & 0x03) << 4) | (second >> 4)];
    output += hasSecond ? BASE64_ALPHABET[((second & 0x0f) << 2) | (third >> 6)] : '=';
    output += hasThird ? BASE64_ALPHABET[third & 0x3f] : '=';
  }
  return output;
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** Normalizes string / JSON / binary upload data to base64 plus its text form for the fallback store. */
function serializeUploadData(data: unknown): { text: string; base64: string } | null {
  if (data instanceof Uint8Array) {
    return { text: decodeUtf8(data), base64: bytesToBase64(data) };
  }
  if (data instanceof ArrayBuffer) {
    const bytes = new Uint8Array(data);
    return { text: decodeUtf8(bytes), base64: bytesToBase64(bytes) };
  }
  let text: string;
  if (typeof data === 'string') {
    text = data;
  } else {
    try {
      const serialized = JSON.stringify(data);
      if (typeof serialized !== 'string') return null;
      text = serialized;
    } catch {
      return null;
    }
  }
  return { text, base64: bytesToBase64(encodeUtf8(text)) };
}

function readFallbackFile(path: string): HostFileFetchResult {
  const text = fallbackFiles.get(path);
  if (text === undefined) return { ok: true, found: false, path, backend: 'fallback' };
  return { ok: true, found: true, path, text, backend: 'fallback' };
}

/**
 * Uploads a JSON export or auxiliary data file to the host file storage.
 * `data` may be a string, a JSON-serializable value, or raw bytes.
 */
export async function uploadHostFile(
  pathInput: string,
  data: unknown,
  options: HostFileRequestOptions = {},
): Promise<HostFileUploadResult> {
  let path: string;
  try {
    path = normalizeHostFilePath(pathInput);
  } catch (error) {
    return { ok: false, path: String(pathInput ?? ''), error: getErrorText(error) };
  }
  const payload = serializeUploadData(data);
  if (!payload) return { ok: false, path, error: '文件内容无法序列化。' };
  if (options.signal?.aborted) return { ok: false, path, aborted: true, error: '上传文件已取消。' };

  const fetchFn = getFetch();
  if (!fetchFn) {
    fallbackFiles.set(path, payload.text);
    return { ok: true, path, backend: 'fallback' };
  }

  let response: Response;
  try {
    response = await fetchFn.call(globalThis, '/api/files/upload', {
      method: 'POST',
      headers: buildRequestHeaders(options.headers),
      body: JSON.stringify({ name: path, data: payload.base64 }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (isAbortLike(error, options.signal)) return { ok: false, path, aborted: true, error: '上传文件已取消。' };
    fallbackFiles.set(path, payload.text);
    return { ok: true, path, backend: 'fallback' };
  }

  if (response.ok) {
    fallbackFiles.delete(path);
    return { ok: true, path, backend: 'host', status: response.status };
  }
  if (ENDPOINT_ABSENT_STATUSES.has(response.status)) {
    fallbackFiles.set(path, payload.text);
    return { ok: true, path, backend: 'fallback', status: response.status };
  }
  return {
    ok: false,
    path,
    backend: 'host',
    status: response.status,
    error: `上传文件失败（HTTP ${response.status}）。`,
  };
}

/**
 * Reads a file from host file storage.
 * `ok: true, found: false` proves absence (host 404 or absent endpoint);
 * `ok: false` means the read failed and absence is not proven.
 */
export async function fetchHostFile(
  pathInput: string,
  options: HostFileRequestOptions = {},
): Promise<HostFileFetchResult> {
  let path: string;
  try {
    path = normalizeHostFilePath(pathInput);
  } catch (error) {
    return { ok: false, found: false, path: String(pathInput ?? ''), error: getErrorText(error) };
  }
  if (options.signal?.aborted) return { ok: false, found: false, path, aborted: true, error: '读取文件已取消。' };

  const fetchFn = getFetch();
  if (!fetchFn) return readFallbackFile(path);

  let response: Response;
  try {
    response = await fetchFn.call(globalThis, buildHostFileReadUrl(path), {
      method: 'GET',
      headers: buildRequestHeaders(options.headers),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (isAbortLike(error, options.signal)) {
      return { ok: false, found: false, path, aborted: true, error: '读取文件已取消。' };
    }
    const fallbackHit = readFallbackFile(path);
    if (fallbackHit.found) return fallbackHit;
    return { ok: false, found: false, path, error: `读取文件失败：${getErrorText(error)}` };
  }

  if (response.ok) {
    try {
      const text = await response.text();
      return { ok: true, found: true, path, text, backend: 'host', status: response.status };
    } catch (error) {
      if (isAbortLike(error, options.signal)) {
        return { ok: false, found: false, path, aborted: true, error: '读取文件已取消。' };
      }
      return {
        ok: false,
        found: false,
        path,
        backend: 'host',
        status: response.status,
        error: `读取文件内容失败：${getErrorText(error)}`,
      };
    }
  }
  if (response.status === 404) {
    const fallbackHit = readFallbackFile(path);
    if (fallbackHit.found) return fallbackHit;
    return { ok: true, found: false, path, backend: 'host', status: 404 };
  }
  if (ENDPOINT_ABSENT_STATUSES.has(response.status)) {
    const fallbackHit = readFallbackFile(path);
    if (fallbackHit.found) return fallbackHit;
    return { ok: true, found: false, path, backend: 'fallback', status: response.status };
  }
  return {
    ok: false,
    found: false,
    path,
    backend: 'host',
    status: response.status,
    error: `读取文件失败（HTTP ${response.status}）。`,
  };
}

function buildDeleteBodyCandidates(path: string): Array<Record<string, string>> {
  return [
    { path: `user/files/${path}` },
    { path: `/user/files/${path}` },
    { path: `files/${path}` },
    { path },
  ];
}

type HostFileProbeResult = 'missing' | 'present' | 'unknown';

async function probeHostFile(path: string, options: HostFileRequestOptions): Promise<HostFileProbeResult> {
  const fetchFn = getFetch();
  if (!fetchFn) return 'unknown';
  const requestOptions: RequestInit = {
    method: 'HEAD',
    headers: buildRequestHeaders(options.headers),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  try {
    let response = await fetchFn.call(globalThis, buildHostFileReadUrl(path), requestOptions);
    if (response.status === 405 || response.status === 501) {
      response = await fetchFn.call(globalThis, buildHostFileReadUrl(path), { ...requestOptions, method: 'GET' });
      try {
        await response.body?.cancel?.();
      } catch {
        // Ignoring body cancellation failure: probe status is what matters.
      }
    }
    if (response.status === 404) return 'missing';
    if (response.ok) return 'present';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Deletes a host file. Uses `/api/files/delete` with the known ST path body
 * conventions; a 404 answer is only trusted after a GET/HEAD probe also
 * proves the file is gone. Falls back to the session store when the endpoint
 * is absent, and always clears any matching fallback entry.
 */
export async function deleteHostFile(
  pathInput: string,
  options: HostFileRequestOptions = {},
): Promise<HostFileDeleteResult> {
  let path: string;
  try {
    path = normalizeHostFilePath(pathInput);
  } catch (error) {
    return { ok: false, path: String(pathInput ?? ''), error: getErrorText(error) };
  }
  if (options.signal?.aborted) return { ok: false, path, aborted: true, error: '删除文件已取消。' };

  const hadFallback = fallbackFiles.delete(path);
  const fetchFn = getFetch();
  if (!fetchFn) return { ok: true, path, backend: 'fallback', missing: !hadFallback };

  let sawHttpResponse = false;
  let sawNonAbsentFailure = false;
  let notFoundSeen = false;
  let lastStatus: number | undefined;
  const attemptErrors: string[] = [];

  for (const body of buildDeleteBodyCandidates(path)) {
    try {
      const response = await fetchFn.call(globalThis, '/api/files/delete', {
        method: 'POST',
        headers: buildRequestHeaders(options.headers),
        body: JSON.stringify(body),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      sawHttpResponse = true;
      lastStatus = response.status;
      if (response.ok) return { ok: true, path, backend: 'host', status: response.status };
      if (response.status === 404) {
        notFoundSeen = true;
        continue;
      }
      if (ENDPOINT_ABSENT_STATUSES.has(response.status)) continue;
      sawNonAbsentFailure = true;
      attemptErrors.push(`HTTP ${response.status}`);
    } catch (error) {
      if (isAbortLike(error, options.signal)) return { ok: false, path, aborted: true, error: '删除文件已取消。' };
      attemptErrors.push(getErrorText(error));
    }
  }

  if (!sawHttpResponse) {
    return { ok: true, path, backend: 'fallback', missing: !hadFallback };
  }
  if (notFoundSeen) {
    const probe = await probeHostFile(path, options);
    if (options.signal?.aborted) return { ok: false, path, aborted: true, error: '删除文件已取消。' };
    if (probe === 'missing') return { ok: true, path, backend: 'host', missing: true, status: 404 };
    if (probe === 'present') {
      return { ok: false, path, backend: 'host', error: '删除未生效：探测到文件仍然存在。' };
    }
    return { ok: false, path, backend: 'host', status: lastStatus, error: '删除结果无法确认：文件存在性探测失败。' };
  }
  if (!sawNonAbsentFailure) {
    return { ok: true, path, backend: 'fallback', missing: !hadFallback, status: lastStatus };
  }
  return {
    ok: false,
    path,
    backend: 'host',
    status: lastStatus,
    error: `删除文件失败（${attemptErrors.join('；') || `HTTP ${lastStatus ?? '未知'}`}）。`,
  };
}
