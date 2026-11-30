import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';
const KNOWN_SCRIPT_NAMES_ACU = [
  'index.bundle.js',
  'index.js',
  'acu-database.js',
  'database.js',
];

function isNodeRuntime_ACU(): boolean {
  try {
    const nodeProcess = (globalThis as any).process;
    return typeof nodeProcess !== 'undefined' && !!nodeProcess?.versions?.node;
  } catch {
    return false;
  }
}

function resolveFromNodeModules_ACU(fileName: string): string | null {
  if (!isNodeRuntime_ACU()) return null;
  try {
    return new URL('../../../node_modules/sql.js/dist/' + fileName, import.meta.url).toString();
  } catch {
    return null;
  }
}

function safeDocument_ACU(): Document | null {
  try {
    return typeof document !== 'undefined' ? document : null;
  } catch {
    return null;
  }
}

function safeLocation_ACU(): Location | null {
  try {
    return typeof location !== 'undefined' ? location : null;
  } catch {
    return null;
  }
}


function directoryOfUrl_ACU(url: string): string | null {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/');
    segments.pop();
    parsed.pathname = segments.join('/') + '/';
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveFromExplicitOverride_ACU(fileName: string): string | null {
  try {
    const override = (globalThis as any).ACU_SQL_WASM_URL_ACU;
    if (typeof override !== 'string' || !override.trim()) return null;
    const trimmed = override.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      logWarn_ACU('[SQLite] ACU_SQL_WASM_URL_ACU 不是合法 URL，已忽略:', trimmed);
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      logWarn_ACU('[SQLite] ACU_SQL_WASM_URL_ACU 仅支持 http/https 协议，已忽略:', trimmed);
      return null;
    }
    const pathname = parsed.pathname.endsWith('/') ? parsed.pathname : parsed.pathname + '/';
    const base = parsed.origin + pathname;
    return new URL(fileName, base).toString();
  } catch {
    return null;
  }
}

function resolveFromImportMetaUrl_ACU(fileName: string): string | null {
  try {
    if (typeof import.meta === 'undefined' || !import.meta.url) return null;
    return directoryOfUrl_ACU(import.meta.url) ? new URL(fileName, directoryOfUrl_ACU(import.meta.url)!).toString() : null;
  } catch {
    return null;
  }
}

function resolveFromHostedScript_ACU(fileName: string): string | null {
  const doc = safeDocument_ACU();
  if (!doc) return null;
  try {
    const currentScript = (doc as any).currentScript as HTMLScriptElement | null;
    if (currentScript?.src) {
      const dir = directoryOfUrl_ACU(currentScript.src);
      if (dir) return new URL(fileName, dir).toString();
    }
    const scripts = Array.from(doc.querySelectorAll('script[src]')) as HTMLScriptElement[];
    for (const script of scripts) {
      const src = String(script.src || '');
      if (KNOWN_SCRIPT_NAMES_ACU.some((name) => src.includes(name))) {
        const dir = directoryOfUrl_ACU(src);
        if (dir) return new URL(fileName, dir).toString();
      }
    }
    return null;
  } catch {
    return null;
  }
}

function resolveFromPageDirectory_ACU(fileName: string): string | null {
  const loc = safeLocation_ACU();
  if (!loc) return null;
  try {
    const base = loc.origin + loc.pathname.replace(/\/[^/]*$/, '/');
    return new URL(fileName, base).toString();
  } catch {
    return null;
  }
}

export function resolveSqlWasmUrl_ACU(fileName: string): string {
  const candidates = [
    resolveFromExplicitOverride_ACU(fileName),
    resolveFromNodeModules_ACU(fileName),
    resolveFromImportMetaUrl_ACU(fileName),
    resolveFromHostedScript_ACU(fileName),
    resolveFromPageDirectory_ACU(fileName),
  ];
  const resolved = candidates.find((value): value is string => !!value);
  if (!resolved) {
    return fileName;
  }
  try {
    const url = new URL(resolved);
    logDebug_ACU('[SQLite] wasm 解析: ' + url.origin + url.pathname);
  } catch {
  }
  return resolved;
}
