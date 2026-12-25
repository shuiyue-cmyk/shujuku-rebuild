/**
 * infra/sqlite/wasm-locator.ts — Zero-global-state SQLite WASM binary & URL locator.
 *
 * Resolution order for `resolveSqlWasmUrl`:
 * 1. Explicit override URL (`options.overrideUrl`, or `globalThis.ACU_SQL_WASM_URL_ACU`
 *    only when `options.allowGlobalOverride === true`) — http/https only, query/hash stripped.
 * 2. Node test/runtime environment: `node_modules/sql.js/dist/<fileName>`.
 * 3. `import.meta.url` directory.
 * 4. Hosted `<script src>` (`document.currentScript` or known bundle names).
 * 5. Current page directory (`location.origin + dir(location.pathname)`).
 *
 * Logs ONLY `origin + pathname` to avoid leaking query parameters or tokens.
 */

import type { Logger } from '../../core/contracts';
import { NOOP_LOGGER } from '../../core/contracts';

const DEFAULT_WASM_FILENAME = 'sql-wasm.wasm';

const KNOWN_SCRIPT_NAMES: readonly string[] = [
  'index.bundle.js',
  'index.js',
  'acu-database.js',
  'database.js',
];

export interface DecodeInlineWasmOptions {
  /**
   * Explicitly opt in to reading `globalThis.__ACU_SQLITE_WASM_BASE64__` when
   * no `base64` argument is passed. Defaults to `false` to prevent implicit global reads.
   */
  readonly allowGlobalFallback?: boolean;
  readonly logger?: Logger;
}

export interface WasmLocationLike {
  readonly origin: string;
  readonly pathname: string;
}

export interface WasmLocatorOptions {
  /** Explicit directory/file override URL (must use `http:` or `https:`). */
  readonly overrideUrl?: string;
  /**
   * Explicitly opt in to reading `globalThis.ACU_SQL_WASM_URL_ACU` when
   * `overrideUrl` is not provided. Defaults to `false`.
   */
  readonly allowGlobalOverride?: boolean;
  /** Override `import.meta.url` (primarily for deterministic tests). */
  readonly importMetaUrl?: string;
  /** Override Node runtime detection (primarily for deterministic tests). */
  readonly isNode?: boolean;
  /** Override `document` lookup (primarily for deterministic tests). */
  readonly documentRef?: Document | null;
  /** Override `location` lookup (primarily for deterministic tests). */
  readonly locationRef?: WasmLocationLike | null;
  readonly logger?: Logger;
}

function readGlobalRecord(): Record<string, unknown> {
  return globalThis as unknown as Record<string, unknown>;
}

function detectNodeRuntime(): boolean {
  try {
    const proc = readGlobalRecord()['process'];
    if (!proc || typeof proc !== 'object') return false;
    const versions = (proc as Record<string, unknown>)['versions'];
    if (!versions || typeof versions !== 'object') return false;
    return typeof (versions as Record<string, unknown>)['node'] === 'string';
  } catch {
    return false;
  }
}

function safeDocument(): Document | null {
  try {
    return typeof document !== 'undefined' ? document : null;
  } catch {
    return null;
  }
}

function safeLocation(): WasmLocationLike | null {
  try {
    if (typeof location === 'undefined') return null;
    if (typeof location.origin !== 'string' || typeof location.pathname !== 'string') {
      return null;
    }
    return { origin: location.origin, pathname: location.pathname };
  } catch {
    return null;
  }
}

function formatSafeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return `${parsed.protocol}${parsed.pathname}`;
  } catch {
    return '(invalid-url)';
  }
}

function directoryOfUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/');
    segments.pop();
    parsed.pathname = `${segments.join('/')}/`;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

function decodeBase64ToBytes(encoded: string): Uint8Array {
  const cleaned = encoded.trim();
  if (!cleaned) {
    throw new Error('Inline WASM base64 string is empty.');
  }

  if (typeof atob === 'function') {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  const bufferCtor = readGlobalRecord()['Buffer'] as
    | { from?: (input: string, encoding: string) => Uint8Array }
    | undefined;
  if (bufferCtor && typeof bufferCtor.from === 'function') {
    const buf = bufferCtor.from(cleaned, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  throw new Error('No base64 decoder available in current runtime.');
}

async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('DecompressionStream is unavailable; cannot decompress gzipped inline WASM.');
  }

  const stream = new DecompressionStream('gzip');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();

  const readAll = async (): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    let totalLength = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        totalLength += value.byteLength;
      }
    }
    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  };

  const writeAll = (async (): Promise<void> => {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await writer.write(copy);
    await writer.close();
  })();

  const [decompressed] = await Promise.all([readAll(), writeAll]);
  return decompressed;
}

/**
 * Decodes an inline base64 WASM payload into raw bytes.
 * Reads `globalThis.__ACU_SQLITE_WASM_BASE64__` ONLY when `options.allowGlobalFallback === true`.
 * Returns `null` when no payload is provided.
 */
export function decodeInlineWasmBase64(
  base64?: string,
  options: DecodeInlineWasmOptions = {},
): Uint8Array | null {
  const logger = options.logger ?? NOOP_LOGGER;
  let source: unknown = base64;

  if (source === undefined && options.allowGlobalFallback === true) {
    // Dot access is required so Rollup replace injects the inline gzipped WASM base64 in bundle builds.
    const inlineGlobal = (globalThis as { __ACU_SQLITE_WASM_BASE64__?: string }).__ACU_SQLITE_WASM_BASE64__;
    source = inlineGlobal;
  }

  if (typeof source !== 'string' || !source.trim()) {
    return null;
  }

  const bytes = decodeBase64ToBytes(source);
  logger.debug(`[SQLite] Decoded inline WASM base64 (${bytes.byteLength} bytes)`);
  return bytes;
}

/**
 * Decodes an inline base64 WASM payload and transparently decompresses gzip payloads
 * (detected via magic bytes `0x1f 0x8b`).
 */
export async function decodeInlineWasmBinary(
  base64?: string,
  options: DecodeInlineWasmOptions = {},
): Promise<Uint8Array | null> {
  const bytes = decodeInlineWasmBase64(base64, options);
  if (!bytes) return null;

  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const inflated = await gunzipBytes(bytes);
    const logger = options.logger ?? NOOP_LOGGER;
    logger.debug(`[SQLite] Decompressed gzip inline WASM (${bytes.byteLength} -> ${inflated.byteLength} bytes)`);
    return inflated;
  }
  return bytes;
}

// Decoded global inline WASM is immutable per bundle; cache the decode (+gzip)
// so repeated engine construction never re-decodes the ~1.5MB payload.
let cachedGlobalInlineWasm: Promise<Uint8Array | null> | null = null;

/**
 * Returns the decoded inline WASM from `globalThis.__ACU_SQLITE_WASM_BASE64__`,
 * decoding at most once per process. Each call returns a defensive copy.
 */
export async function decodeGlobalInlineWasmBinary(
  options: DecodeInlineWasmOptions = {},
): Promise<Uint8Array | null> {
  if (!cachedGlobalInlineWasm) {
    const pending = decodeInlineWasmBinary(undefined, { ...options, allowGlobalFallback: true });
    cachedGlobalInlineWasm = pending.catch((error: unknown) => {
      if (cachedGlobalInlineWasm === pending) {
        cachedGlobalInlineWasm = null;
      }
      throw error;
    });
  }
  const decoded = await cachedGlobalInlineWasm;
  return decoded ? decoded.slice() : null;
}

/** Test hook: drops the cached global inline WASM decode. */
export function clearCachedGlobalInlineWasmForTests(): void {
  cachedGlobalInlineWasm = null;
}

function resolveFromExplicitOverride(
  fileName: string,
  options: WasmLocatorOptions,
  logger: Logger,
): string | null {
  let rawOverride: unknown = options.overrideUrl;
  if (rawOverride === undefined && options.allowGlobalOverride === true) {
    rawOverride = readGlobalRecord()['ACU_SQL_WASM_URL_ACU'];
  }

  if (typeof rawOverride !== 'string' || !rawOverride.trim()) {
    return null;
  }

  const trimmed = rawOverride.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    logger.warn('[SQLite] Ignored malformed WASM override URL.');
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    logger.warn(`[SQLite] Ignored WASM override URL with unsupported protocol: ${parsed.protocol}`);
    return null;
  }

  // Treat override as directory; strip query/hash to prevent leaking tokens.
  const normalizedPathname = parsed.pathname.endsWith('/')
    ? parsed.pathname
    : `${parsed.pathname}/`;
  const base = `${parsed.origin}${normalizedPathname}`;
  return new URL(fileName, base).toString();
}

function resolveFromNodeModules(
  fileName: string,
  metaUrl: string | null,
  isNode: boolean,
): string | null {
  if (!isNode || !metaUrl) return null;
  try {
    // From source/src/infra/sqlite/wasm-locator.ts -> source/node_modules/sql.js/dist/
    return new URL(`../../../node_modules/sql.js/dist/${fileName}`, metaUrl).toString();
  } catch {
    return null;
  }
}

function resolveFromImportMetaUrl(fileName: string, metaUrl: string | null): string | null {
  if (!metaUrl) return null;
  const dir = directoryOfUrl(metaUrl);
  if (!dir) return null;
  try {
    return new URL(fileName, dir).toString();
  } catch {
    return null;
  }
}

function resolveFromHostedScript(fileName: string, doc: Document | null): string | null {
  if (!doc) return null;
  try {
    const currentScript = doc.currentScript as HTMLScriptElement | null;
    if (currentScript?.src) {
      const dir = directoryOfUrl(currentScript.src);
      if (dir) return new URL(fileName, dir).toString();
    }

    const scripts = Array.from(doc.querySelectorAll('script[src]')) as HTMLScriptElement[];
    for (const script of scripts) {
      const src = String(script.src ?? '');
      if (KNOWN_SCRIPT_NAMES.some(name => src.includes(name))) {
        const dir = directoryOfUrl(src);
        if (dir) return new URL(fileName, dir).toString();
      }
    }
    return null;
  } catch {
    return null;
  }
}

function resolveFromPageDirectory(fileName: string, loc: WasmLocationLike | null): string | null {
  if (!loc) return null;
  try {
    const normalizedDir = loc.pathname.replace(/\/[^/]*$/, '/');
    const base = `${loc.origin}${normalizedDir}`;
    return new URL(fileName, base).toString();
  } catch {
    return null;
  }
}

function readDefaultImportMetaUrl(): string | null {
  try {
    return typeof import.meta !== 'undefined' && typeof import.meta.url === 'string'
      ? import.meta.url
      : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the URL of a `sql.js` WASM asset across explicit override, Node,
 * extension (`import.meta.url`), hosted `<script>`, and page directory environments.
 *
 * Returns `null` when no valid URL can be determined.
 * Logs only `origin + pathname` (never query strings or hashes).
 */
export function resolveSqlWasmUrl(
  fileName: string = DEFAULT_WASM_FILENAME,
  options: WasmLocatorOptions = {},
): string | null {
  const logger = options.logger ?? NOOP_LOGGER;
  const targetFile = fileName.trim() || DEFAULT_WASM_FILENAME;
  const metaUrl = options.importMetaUrl !== undefined ? options.importMetaUrl : readDefaultImportMetaUrl();
  const isNode = options.isNode !== undefined ? options.isNode : detectNodeRuntime();
  const doc = options.documentRef !== undefined ? options.documentRef : safeDocument();
  const loc = options.locationRef !== undefined ? options.locationRef : safeLocation();

  const resolved =
    resolveFromExplicitOverride(targetFile, options, logger) ??
    resolveFromNodeModules(targetFile, metaUrl, isNode) ??
    resolveFromImportMetaUrl(targetFile, metaUrl) ??
    resolveFromHostedScript(targetFile, doc) ??
    resolveFromPageDirectory(targetFile, loc);

  if (!resolved) {
    return null;
  }

  logger.debug(`[SQLite] Resolved WASM URL: ${formatSafeUrlForLog(resolved)}`);
  return resolved;
}
