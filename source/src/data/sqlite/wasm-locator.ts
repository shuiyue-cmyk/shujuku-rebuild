/**
 * sql.js runtime initialization and WASM asset resolution.
 *
 * Build injects one engine implementation for `__ACU_SQLITE_ENGINE_IMPORT__`
 * (wasm or asm) and sets `globalThis.__ACU_SQLITE_ENGINE__`. Wasm builds also
 * inline the (possibly gzip-compressed) wasm binary as base64 in
 * `globalThis.__ACU_SQLITE_WASM_BASE64__`; a wasm build without it fails hard
 * instead of silently falling back to fetching. One runtime is shared across
 * every database instance.
 */
import { readSqliteEngine } from '../../core/constants';
import { logDebug, logError, logWarn } from '../../core/utils/logger';

// Build replaces this placeholder with the concrete sql.js module (see rollup replace + vitest alias).
// @ts-ignore -- resolved only after build-time replacement
import initSqlJsModule from '__ACU_SQLITE_ENGINE_IMPORT__';

export interface SqliteRuntimeInitOptions {
  wasmBinary?: Uint8Array;
  locateFile?: (fileName: string) => string;
}

type InitSqlJs = (options?: SqliteRuntimeInitOptions) => Promise<SqlJsStatic>;

const initSqlJs = initSqlJsModule as unknown as InitSqlJs;

/** SQLite runtime cannot be created (missing engine module, bad inline wasm, etc.). */
export class SqliteRuntimeUnavailableError extends Error {
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'SqliteRuntimeUnavailableError';
    this.cause = cause;
  }
}

// ── WASM URL resolution (fallback for asm engine / unbundled development) ──

const KNOWN_SCRIPT_NAMES = ['index.bundle.js', 'index.js', 'acu-database.js', 'database.js'];

function isNodeRuntime(): boolean {
  try {
    const nodeProcess = (globalThis as any).process;
    return typeof nodeProcess !== 'undefined' && !!nodeProcess?.versions?.node;
  } catch {
    return false;
  }
}

/** Node/test runtime only; pure URL construction, no fs/require. */
function resolveFromNodeModules(fileName: string): string | null {
  if (!isNodeRuntime()) return null;
  try {
    return new URL(`../../../node_modules/sql.js/dist/${fileName}`, import.meta.url).toString();
  } catch {
    return null;
  }
}

function safeDocument(): Document | null {
  try {
    return typeof document !== 'undefined' ? document : null;
  } catch {
    return null;
  }
}

function safeLocation(): Location | null {
  try {
    return typeof location !== 'undefined' ? location : null;
  } catch {
    return null;
  }
}

function directoryOfUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/');
    segments.pop();
    parsed.pathname = `${segments.join('/')}/`;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Optional http/https base URL override: `globalThis.ACU_SQL_WASM_URL_ACU`. */
function resolveFromExplicitOverride(fileName: string): string | null {
  try {
    const override = (globalThis as any).ACU_SQL_WASM_URL_ACU;
    if (typeof override !== 'string' || !override.trim()) return null;
    const trimmed = override.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      logWarn('[SQLite] ACU_SQL_WASM_URL_ACU 不是合法 URL，已忽略:', trimmed);
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      logWarn('[SQLite] ACU_SQL_WASM_URL_ACU 仅支持 http/https 协议，已忽略:', trimmed);
      return null;
    }
    // Treat override as a directory and drop query/hash so tokens never reach the wasm URL.
    const pathname = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
    return new URL(fileName, parsed.origin + pathname).toString();
  } catch {
    return null;
  }
}

function resolveFromImportMetaUrl(fileName: string): string | null {
  try {
    if (typeof import.meta === 'undefined' || !import.meta.url) return null;
    const dir = directoryOfUrl(import.meta.url);
    return dir ? new URL(fileName, dir).toString() : null;
  } catch {
    return null;
  }
}

function resolveFromHostedScript(fileName: string): string | null {
  const doc = safeDocument();
  if (!doc) return null;
  try {
    const currentScript = doc.currentScript as HTMLScriptElement | null;
    if (currentScript?.src) {
      const dir = directoryOfUrl(currentScript.src);
      if (dir) return new URL(fileName, dir).toString();
    }
    const scripts = Array.from(doc.querySelectorAll('script[src]')) as HTMLScriptElement[];
    for (const script of scripts) {
      const src = String(script.src || '');
      if (KNOWN_SCRIPT_NAMES.some((name) => src.includes(name))) {
        const dir = directoryOfUrl(src);
        if (dir) return new URL(fileName, dir).toString();
      }
    }
    return null;
  } catch {
    return null;
  }
}

function resolveFromPageDirectory(fileName: string): string | null {
  const loc = safeLocation();
  if (!loc) return null;
  try {
    const base = loc.origin + loc.pathname.replace(/\/[^/]*$/, '/');
    return new URL(fileName, base).toString();
  } catch {
    return null;
  }
}

/**
 * Resolves the wasm file URL requested by the sql.js runtime.
 * Only origin + pathname are logged so query parameters never leak.
 */
export function resolveSqlWasmUrl(fileName: string): string {
  const resolved = [
    resolveFromExplicitOverride(fileName),
    resolveFromNodeModules(fileName),
    resolveFromImportMetaUrl(fileName),
    resolveFromHostedScript(fileName),
    resolveFromPageDirectory(fileName),
  ].find((value): value is string => !!value);
  if (!resolved) return fileName;
  try {
    const url = new URL(resolved);
    logDebug(`[SQLite] wasm 解析: ${url.origin}${url.pathname}`);
  } catch {
    // Non-URL fallback path; nothing to log.
  }
  return resolved;
}

// ── Inline wasm decoding ───────────────────────────────────────────

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = new Map<string, number>();
for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
  BASE64_LOOKUP.set(BASE64_ALPHABET[index], index);
}

function decodeBase64Manually(clean: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < clean.length; index += 4) {
    const a = BASE64_LOOKUP.get(clean[index]) ?? 0;
    const b = BASE64_LOOKUP.get(clean[index + 1]) ?? 0;
    const c = BASE64_LOOKUP.get(clean[index + 2]) ?? 0;
    const d = BASE64_LOOKUP.get(clean[index + 3]) ?? 0;
    bytes.push((a << 2) | (b >> 4));
    if (index + 2 < clean.length) bytes.push(((b & 15) << 4) | (c >> 2));
    if (index + 3 < clean.length) bytes.push(((c & 3) << 6) | d);
  }
  return new Uint8Array(bytes);
}

/** Decodes base64 into bytes using Node Buffer, browser atob, or a pure-JS fallback. */
export function decodeSqlWasmBase64(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  const nodeBuffer = (globalThis as any).Buffer;
  if (nodeBuffer && typeof nodeBuffer.from === 'function') {
    return new Uint8Array(nodeBuffer.from(clean, 'base64'));
  }
  const atobFn = (globalThis as any).atob;
  if (typeof atobFn === 'function') {
    const binary = atobFn(clean) as string;
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }
  return decodeBase64Manually(clean.replace(/=+$/, ''));
}

async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const DecompressionStreamCtor = (globalThis as any).DecompressionStream;
  if (typeof DecompressionStreamCtor !== 'function') {
    throw new Error('当前运行时缺少 DecompressionStream，无法解压内联 SQLite WASM');
  }
  const stream = new DecompressionStreamCtor('gzip');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();

  const readAll = async (): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    let totalLength = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      chunks.push(chunk);
      totalLength += chunk.byteLength;
    }
    const out = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  };

  // Read and write concurrently so large payloads cannot deadlock on the stream buffer.
  const writeAll = (async () => {
    try {
      await writer.write(bytes);
      await writer.close();
    } catch (error) {
      try {
        await writer.abort(error);
      } catch {
        // Preserve the original stream error.
      }
      throw error;
    }
  })();

  const [decompressed] = await Promise.all([readAll(), writeAll]);
  return decompressed;
}

/** Decodes inline wasm base64; gzip payloads (0x1f 0x8b) are decompressed. */
export async function decodeInlineWasmBinary(base64: string): Promise<Uint8Array> {
  const bytes = decodeSqlWasmBase64(base64);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return gunzipBytes(bytes);
  }
  return bytes;
}

/**
 * Builds sql.js init options. Wasm builds must provide inline base64 data;
 * only builds without the `wasm` marker (ascii/asm engine) may rely on locateFile.
 */
export async function buildSqlJsInitOptions(): Promise<SqliteRuntimeInitOptions> {
  const options: SqliteRuntimeInitOptions = {
    locateFile: (fileName: string) => resolveSqlWasmUrl(fileName),
  };
  // Literal member access is required: build-time rollup replace rewrites this exact global.
  const inlineBase64 = (globalThis as any).__ACU_SQLITE_WASM_BASE64__;
  if (typeof inlineBase64 === 'string' && inlineBase64.length > 0) {
    try {
      options.wasmBinary = await decodeInlineWasmBinary(inlineBase64);
      logDebug(`[SQLite引擎] 使用内联 wasmBinary (${options.wasmBinary.byteLength} bytes)`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SqliteRuntimeUnavailableError(`内联 wasm base64 解码失败: ${message}`, error);
    }
    return options;
  }
  if (readSqliteEngine() === 'wasm') {
    throw new SqliteRuntimeUnavailableError(
      'wasm 引擎缺少内联 wasm（globalThis.__ACU_SQLITE_WASM_BASE64__ 未注入）。'
      + '单文件产物必须由构建期注入 base64 wasm；请检查 rollup replace 配置。',
    );
  }
  return options;
}

// ── Shared runtime singleton ───────────────────────────────────────

let sharedRuntime: SqlJsStatic | null = null;
let pendingInit: Promise<SqlJsStatic> | null = null;

/** Test-only reset of the module-level runtime cache. */
export function resetSqlJsRuntimeCache(): void {
  sharedRuntime = null;
  pendingInit = null;
}

/**
 * Initializes sql.js once per process. Concurrent callers share one promise;
 * a failed initialization clears the promise so a later call can retry.
 */
export async function initSqlJsCached(): Promise<SqlJsStatic> {
  if (sharedRuntime) return sharedRuntime;
  if (typeof initSqlJs !== 'function') {
    throw new SqliteRuntimeUnavailableError(
      'sql.js 引擎未加载：initSqlJs 函数不存在。'
      + '请检查构建产物是否正确打包 sql-wasm.js 与内联 wasm（base64），或 CDN 是否可达。',
    );
  }
  if (!pendingInit) {
    pendingInit = (async () => {
      try {
        logDebug('[SQLite引擎] 正在初始化 sql.js...');
        const options = await buildSqlJsInitOptions();
        const runtime = await initSqlJs(options);
        logDebug('[SQLite引擎] sql.js 初始化成功');
        return runtime;
      } catch (error) {
        if (error instanceof SqliteRuntimeUnavailableError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        logError('[SQLite引擎] sql.js 初始化失败:', message);
        throw new SqliteRuntimeUnavailableError(`sql.js 初始化失败: ${message}`, error);
      }
    })();
  }
  const currentInit = pendingInit;
  try {
    const runtime = await currentInit;
    sharedRuntime = runtime;
    return runtime;
  } catch (error) {
    if (pendingInit === currentInit) pendingInit = null;
    throw error;
  }
}
