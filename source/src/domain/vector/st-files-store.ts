/**
 * domain/vector/st-files-store.ts — SillyTavern / TauriTavern remote file
 * storage for vector index packs and manifests, restoring baseline
 * (`d681465c` `vector-index-st-files-storage.ts`) cross-device sync.
 *
 * Clean dependency injection only: the caller supplies `fetchFn` plus a
 * request-header source (`getRequestHeaders` callback or a host object
 * exposing `getRequestHeaders()`, used for the CSRF header). Zero
 * `localStorage`, zero global singletons, zero legacy imports. Every
 * request is timeout-bounded via `AbortController`.
 */

import { NOOP_LOGGER, type Logger } from '../../core/contracts';
import type { IExternalVectorFileStore } from '../m5-contracts';
import { computeUtf8ByteLength } from './vector-config';

export const DEFAULT_ST_FILES_UPLOAD_PATH = '/api/files/upload';
export const DEFAULT_ST_FILES_DELETE_PATH = '/api/files/delete';
export const DEFAULT_ST_FILES_USER_FILES_BASE_PATH = '/user/files';
export const DEFAULT_ST_FILES_TIMEOUT_MS = 30_000;

/** Minimal fetch surface this store needs (real `fetch` satisfies it). */
export type StFilesFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Anything that can vend CSRF/request headers (e.g. `IHostGateway`). */
export interface StFilesRequestHeaderSource {
  getRequestHeaders(): Record<string, string>;
}

export interface StFilesVectorExternalStoreOptions {
  readonly fetchFn?: StFilesFetchFn;
  /** CSRF header provider; takes precedence over `host`. */
  readonly getRequestHeaders?: () => Record<string, string>;
  /** Host object exposing `getRequestHeaders()` (e.g. the TT host gateway). */
  readonly host?: StFilesRequestHeaderSource;
  readonly timeoutMs?: number;
  readonly uploadPath?: string;
  readonly deletePath?: string;
  readonly userFilesBasePath?: string;
  /** Millisecond clock used for the read cache-buster (defaults to `Date.now`). */
  readonly now?: () => number;
  readonly logger?: Logger;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** UTF-8 encodes `text` and base64-encodes the bytes without Node `Buffer`/`btoa`. */
export function encodeUtf8Base64(text: string): string {
  const bytes: number[] = [];
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint < 0x80) {
      bytes.push(codePoint);
    } else if (codePoint < 0x800) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint < 0x10000) {
      bytes.push(0xe0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 0x3f), 0x80 | (codePoint & 0x3f));
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const first = bytes[i] ?? 0;
    const second = bytes[i + 1];
    const third = bytes[i + 2];
    output += alphabet[first >> 2] ?? '';
    output += alphabet[((first & 0x03) << 4) | ((second ?? 0) >> 4)] ?? '';
    output += second === undefined ? '=' : (alphabet[((second & 0x0f) << 2) | ((third ?? 0) >> 6)] ?? '');
    output += third === undefined ? '=' : (alphabet[third & 0x3f] ?? '');
  }
  return output;
}

function hasUnsafePath(path: string): boolean {
  return path.includes('\\') || path.includes('\0') || path.split('/').some(segment => segment === '..');
}

function encodeUserFilePath(path: string): string {
  return path
    .split('/')
    .filter(segment => segment.length > 0)
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

function normalizeDeletePathInput(path: string): string {
  return path
    .trim()
    .replace(/^\/+/, '')
    .replace(/^user\/files\//, '')
    .replace(/^files\//, '');
}

/**
 * `IExternalVectorFileStore` backed by ST/TT user files:
 * uploads via `POST /api/files/upload` (base64 JSON body, CSRF headers from
 * the injected host), downloads via `GET /user/files/<path>`, deletes via
 * `POST /api/files/delete` with the baseline multi-candidate path bodies
 * and an existence probe before claiming a 404-only deletion succeeded.
 *
 * Failures are reported through the store contract (`{ ok: false }` /
 * `null` / `false`) instead of throwing, so callers can fall back to a
 * local hot cache gracefully.
 */
export class StFilesVectorExternalStore implements IExternalVectorFileStore {
  /** Duck-type marker so `VectorIndexStore` can auto-pair an ST remote tier with a local hot cache. */
  readonly isStFilesVectorStore = true as const;

  private readonly fetchFn: StFilesFetchFn;
  private readonly getRequestHeadersFn: (() => Record<string, string>) | undefined;
  private readonly timeoutMs: number;
  private readonly uploadPath: string;
  private readonly deletePath: string;
  private readonly userFilesBasePath: string;
  private readonly now: () => number;
  private readonly logger: Logger;
  private preferredDeleteLabel: string | undefined;

  constructor(options: StFilesVectorExternalStoreOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((input: string, init?: RequestInit): Promise<Response> => globalThis.fetch(input, init));
    const host = options.host;
    this.getRequestHeadersFn = options.getRequestHeaders ?? (host ? (): Record<string, string> => host.getRequestHeaders() : undefined);
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_ST_FILES_TIMEOUT_MS;
    this.uploadPath = (options.uploadPath ?? DEFAULT_ST_FILES_UPLOAD_PATH).trim() || DEFAULT_ST_FILES_UPLOAD_PATH;
    this.deletePath = (options.deletePath ?? DEFAULT_ST_FILES_DELETE_PATH).trim() || DEFAULT_ST_FILES_DELETE_PATH;
    this.userFilesBasePath = (options.userFilesBasePath ?? DEFAULT_ST_FILES_USER_FILES_BASE_PATH).trim().replace(/\/+$/, '') || DEFAULT_ST_FILES_USER_FILES_BASE_PATH;
    this.now = options.now ?? ((): number => Date.now());
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  private buildRequestHeaders(): Record<string, string> {
    let headers: Record<string, string> = {};
    try {
      const provided = this.getRequestHeadersFn?.();
      if (provided && typeof provided === 'object') headers = { ...provided };
    } catch (error) {
      this.logger.warn('[StFilesVectorExternalStore] getRequestHeaders failed:', errorMessage(error));
    }
    const hasContentType = Object.keys(headers).some(key => key.toLowerCase() === 'content-type');
    if (!hasContentType) headers['Content-Type'] = 'application/json';
    return headers;
  }

  private getUserFileUrl(path: string): string {
    return `${this.userFilesBasePath}/${encodeUserFilePath(path)}?t=${this.now()}`;
  }

  private async fetchWithTimeout(input: string, init: RequestInit, label: string): Promise<Response> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout((): void => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      return await this.fetchFn(input, { ...init, signal: controller.signal });
    } catch (error) {
      if (timedOut || (error instanceof Error && error.name === 'AbortError')) {
        throw new Error(`${label}超时（${this.timeoutMs}ms），已中断`);
      }
      throw new Error(`${label}网络失败：${errorMessage(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async writeJson(path: string, data: unknown): Promise<{ ok: boolean; byteLength: number; error?: string }> {
    const name = path.trim().replace(/^\/+/, '');
    if (!name || hasUnsafePath(name)) {
      return { ok: false, byteLength: 0, error: `文件路径不安全：${path}` };
    }
    try {
      const json = JSON.stringify(data);
      const response = await this.fetchWithTimeout(this.uploadPath, {
        method: 'POST',
        headers: this.buildRequestHeaders(),
        body: JSON.stringify({ name, data: encodeUtf8Base64(json) }),
      }, '上传交火向量文件');
      if (!response.ok) {
        const detail = await response.text().catch((): string => response.statusText);
        return { ok: false, byteLength: 0, error: `上传失败 ${response.status}: ${detail}` };
      }
      return { ok: true, byteLength: computeUtf8ByteLength(json) };
    } catch (error) {
      return { ok: false, byteLength: 0, error: errorMessage(error) };
    }
  }

  async readJson<T = unknown>(path: string): Promise<T | null> {
    if (hasUnsafePath(path)) {
      this.logger.warn('[StFilesVectorExternalStore] Refusing unsafe read path:', path);
      return null;
    }
    try {
      const response = await this.fetchWithTimeout(this.getUserFileUrl(path), { method: 'GET' }, '读取交火向量文件');
      if (!response.ok) return null;
      const data: unknown = await response.json();
      return data as T;
    } catch (error) {
      this.logger.warn('[StFilesVectorExternalStore] Read failed:', path, errorMessage(error));
      return null;
    }
  }

  private buildDeleteCandidates(fileName: string): Array<{ label: string; body: Record<string, string> }> {
    const candidates: Array<{ label: string; body: Record<string, string> }> = [];
    const seen = new Set<string>();
    const addCandidate = (label: string, body: Record<string, string>): void => {
      const key = JSON.stringify(body);
      if ((body['path'] || body['name']) && !seen.has(key)) {
        seen.add(key);
        candidates.push({ label, body });
      }
    };
    // Different ST builds have accepted different relative roots for /api/files/delete.
    addCandidate('path:user-files-prefix', { path: `user/files/${fileName}` });
    addCandidate('path:absolute-user-files-prefix', { path: `/user/files/${fileName}` });
    addCandidate('path:files-prefix', { path: `files/${fileName}` });
    addCandidate('path:filename', { path: fileName });
    if (!this.preferredDeleteLabel) return candidates;
    const preferred = candidates.find(candidate => candidate.label === this.preferredDeleteLabel);
    if (!preferred) return candidates;
    return [preferred, ...candidates.filter(candidate => candidate.label !== preferred.label)];
  }

  private async probeFileExists(path: string): Promise<'missing' | 'present' | 'unknown'> {
    try {
      const response = await this.fetchWithTimeout(this.getUserFileUrl(path), { method: 'GET' }, '探测交火向量文件存在性');
      if (response.ok) return 'present';
      return response.status === 404 ? 'missing' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async deleteFile(path: string): Promise<boolean> {
    const normalizedPath = normalizeDeletePathInput(path);
    if (!normalizedPath || hasUnsafePath(normalizedPath)) return false;
    let notFoundSeen = false;
    for (const candidate of this.buildDeleteCandidates(normalizedPath)) {
      try {
        const response = await this.fetchWithTimeout(this.deletePath, {
          method: 'POST',
          headers: this.buildRequestHeaders(),
          body: JSON.stringify(candidate.body),
        }, '删除交火向量文件');
        if (response.ok) {
          this.preferredDeleteLabel = candidate.label;
          return true;
        }
        if (response.status === 404) notFoundSeen = true;
      } catch (error) {
        this.logger.warn('[StFilesVectorExternalStore] Delete candidate failed:', candidate.label, errorMessage(error));
      }
    }
    // Only a probe-confirmed absence may be reported as a successful delete;
    // network/5xx evidence must not pretend the remote file is gone.
    if (notFoundSeen && (await this.probeFileExists(normalizedPath)) === 'missing') return true;
    return false;
  }
}

/** Factory mirroring {@link StFilesVectorExternalStore} for DI composition roots that prefer functions. */
export function createStFilesVectorExternalStore(options: StFilesVectorExternalStoreOptions = {}): StFilesVectorExternalStore {
  return new StFilesVectorExternalStore(options);
}
