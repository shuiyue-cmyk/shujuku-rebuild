import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '@core/contracts';
import {
  decodeInlineWasmBase64,
  decodeInlineWasmBinary,
  resolveSqlWasmUrl,
} from '@infra/sqlite/wasm-locator';

function createSpyLogger(): Logger & { debugMessages: string[]; warnMessages: string[] } {
  const debugMessages: string[] = [];
  const warnMessages: string[] = [];
  return {
    debugMessages,
    warnMessages,
    debug: vi.fn((msg: string) => {
      debugMessages.push(msg);
    }),
    info: vi.fn(),
    warn: vi.fn((msg: string) => {
      warnMessages.push(msg);
    }),
    error: vi.fn(),
  };
}

describe('wasm-locator', () => {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const savedWasmB64 = globalRecord['__ACU_SQLITE_WASM_BASE64__'];
  const savedOverrideUrl = globalRecord['ACU_SQL_WASM_URL_ACU'];

  afterEach(() => {
    if (savedWasmB64 === undefined) {
      delete globalRecord['__ACU_SQLITE_WASM_BASE64__'];
    } else {
      globalRecord['__ACU_SQLITE_WASM_BASE64__'] = savedWasmB64;
    }
    if (savedOverrideUrl === undefined) {
      delete globalRecord['ACU_SQL_WASM_URL_ACU'];
    } else {
      globalRecord['ACU_SQL_WASM_URL_ACU'] = savedOverrideUrl;
    }
  });

  describe('decodeInlineWasmBase64', () => {
    it('returns null when no argument is provided and global fallback is disabled', () => {
      globalRecord['__ACU_SQLITE_WASM_BASE64__'] = btoa('test');
      expect(decodeInlineWasmBase64()).toBeNull();
    });

    it('reads globalThis.__ACU_SQLITE_WASM_BASE64__ when explicitly allowed', () => {
      globalRecord['__ACU_SQLITE_WASM_BASE64__'] = btoa('wasm');
      const bytes = decodeInlineWasmBase64(undefined, { allowGlobalFallback: true });
      expect(bytes).not.toBeNull();
      expect(Array.from(bytes!)).toEqual([0x77, 0x61, 0x73, 0x6d]);
    });

    it('decodes explicit base64 argument accurately (WASM magic header)', () => {
      // \0asm\x01\x00\x00\x00
      const magic = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const encoded = btoa(String.fromCharCode(...magic));
      const decoded = decodeInlineWasmBase64(encoded);
      expect(decoded).toEqual(magic);
    });

    it('returns null for blank strings', () => {
      expect(decodeInlineWasmBase64('   ')).toBeNull();
    });
  });

  describe('decodeInlineWasmBinary', () => {
    it('passes through uncompressed bytes unchanged', async () => {
      const payload = new Uint8Array([0x00, 0x61, 0x73, 0x6d]);
      const encoded = btoa(String.fromCharCode(...payload));
      const result = await decodeInlineWasmBinary(encoded);
      expect(result).toEqual(payload);
    });

    it('transparently decompresses gzipped payloads (0x1f 0x8b)', async () => {
      const original = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const stream = new CompressionStream('gzip');
      const writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();

      const chunks: Uint8Array[] = [];
      const reading = (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) chunks.push(value);
        }
      })();
      await writer.write(original);
      await writer.close();
      await reading;

      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const gz = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        gz.set(c, offset);
        offset += c.byteLength;
      }

      const encoded = btoa(String.fromCharCode(...gz));
      const decoded = await decodeInlineWasmBinary(encoded);
      expect(decoded).toEqual(original);
    });
  });

  describe('resolveSqlWasmUrl', () => {
    it('uses explicit http/https override URL and strips query string/hash', () => {
      const logger = createSpyLogger();
      const url = resolveSqlWasmUrl('sql-wasm.wasm', {
        overrideUrl: 'https://cdn.example.com/assets/sqlite?token=secret#frag',
        isNode: false,
        importMetaUrl: '',
        documentRef: null,
        locationRef: null,
        logger,
      });
      expect(url).toBe('https://cdn.example.com/assets/sqlite/sql-wasm.wasm');
      // Logs only origin + pathname — never query string secrets.
      expect(logger.debugMessages.join('\n')).not.toContain('secret');
      expect(logger.debugMessages.join('\n')).toContain('https://cdn.example.com/assets/sqlite/sql-wasm.wasm');
    });

    it('rejects non-http/https override URLs and falls back', () => {
      const logger = createSpyLogger();
      const url = resolveSqlWasmUrl('sql-wasm.wasm', {
        overrideUrl: 'javascript:alert(1)',
        isNode: false,
        importMetaUrl: 'https://ext.example.com/pkg/bundle.js?secret=abc',
        documentRef: null,
        locationRef: null,
        logger,
      });
      expect(url).toBe('https://ext.example.com/pkg/sql-wasm.wasm');
      expect(logger.warnMessages.length).toBeGreaterThan(0);
      expect(logger.debugMessages.join('\n')).not.toContain('secret=abc');
    });

    it('ignores global override unless allowGlobalOverride is true', () => {
      globalRecord['ACU_SQL_WASM_URL_ACU'] = 'https://global.example.com/wasm/';
      const withoutOptIn = resolveSqlWasmUrl('sql-wasm.wasm', {
        isNode: false,
        importMetaUrl: '',
        documentRef: null,
        locationRef: null,
      });
      expect(withoutOptIn).toBeNull();

      const withOptIn = resolveSqlWasmUrl('sql-wasm.wasm', {
        allowGlobalOverride: true,
        isNode: false,
        importMetaUrl: '',
        documentRef: null,
        locationRef: null,
      });
      expect(withOptIn).toBe('https://global.example.com/wasm/sql-wasm.wasm');
    });

    it('resolves Node node_modules/sql.js/dist path in Node environment', () => {
      const url = resolveSqlWasmUrl('sql-wasm.wasm', { isNode: true });
      expect(url).not.toBeNull();
      expect(url).toBe(new URL('../../../node_modules/sql.js/dist/sql-wasm.wasm', import.meta.url).toString());
    });

    it('resolves from document currentScript and known script tags', () => {
      const fakeDoc = {
        currentScript: { src: 'https://host.example.com/ext/index.js?v=1' },
        querySelectorAll: () => [],
      } as unknown as Document;

      const url = resolveSqlWasmUrl('sql-wasm.wasm', {
        isNode: false,
        importMetaUrl: '',
        documentRef: fakeDoc,
        locationRef: null,
      });
      expect(url).toBe('https://host.example.com/ext/sql-wasm.wasm');
    });

    it('falls back to page directory when no script or import.meta.url is available', () => {
      const url = resolveSqlWasmUrl('sql-wasm.wasm', {
        isNode: false,
        importMetaUrl: '',
        documentRef: null,
        locationRef: { origin: 'https://tavern.local', pathname: '/sub/app/index.html' },
      });
      expect(url).toBe('https://tavern.local/sub/app/sql-wasm.wasm');
    });

    it('returns null when no resolution strategy applies', () => {
      const url = resolveSqlWasmUrl('sql-wasm.wasm', {
        isNode: false,
        importMetaUrl: '',
        documentRef: null,
        locationRef: null,
      });
      expect(url).toBeNull();
    });
  });
});
