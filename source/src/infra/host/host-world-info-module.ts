/**
 * infra/host/host-world-info-module.ts — Verified loader for the host's own
 * `scripts/world-info.js` module.
 *
 * SillyTavern / TauriTavern store a character's auxiliary (additional)
 * worldbooks in `world_info.charLore[].extraBooks` inside that module; the
 * public `getContext()` surface exposes no writer for it. Writing
 * `character.extensions.extra_books` instead has no effect on the host's
 * injection engine, so bare-TT (no TavernHelper) binding must go through
 * `charUpdateAddAuxWorld` here.
 *
 * Safety constraints (restored from the pre-rewrite baseline):
 * - Only import when the plugin code runs in the host window itself
 *   (importing from another realm would execute a second host copy);
 * - Prefer the exact URL the host already loaded (resource entries), then
 *   resolve `scripts/world-info.js` against the document base URI;
 * - Verify module identity: `mod.loadWorldInfo` must be the very function
 *   exposed on `getContext()`, otherwise it is a different instance and is
 *   discarded.
 * Any unsatisfied condition resolves to `null` so callers can degrade to a
 * "manual mount" hint instead of faking success. A custom importer can be
 * injected by tests (same-realm check is then skipped by design).
 */

export interface HostWorldInfoCharLoreEntry {
  readonly name: string;
  readonly extraBooks?: readonly string[];
}

export interface HostWorldInfoModule {
  readonly world_info: {
    readonly charLore?: readonly HostWorldInfoCharLoreEntry[];
    readonly [key: string]: unknown;
  };
  readonly charUpdateAddAuxWorld: (characterKey: string, nameOrNames: string | readonly string[]) => unknown;
  readonly loadWorldInfo: unknown;
}

export type HostWorldInfoModuleImporter = (url: string) => Promise<unknown>;

export interface LoadVerifiedWorldInfoModuleOptions {
  /** Test seam: replaces the real dynamic import. Skips the same-realm check. */
  readonly importer?: HostWorldInfoModuleImporter;
}

const MODULE_PATH = 'scripts/world-info.js';
const MODULE_URL_RE = /\/scripts\/world-info\.js(?:[?#]|$)/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaultImporter(url: string): Promise<unknown> {
  return import(/* webpackIgnore: true */ url);
}

/**
 * Resolves the URL the host itself loaded `scripts/world-info.js` from.
 * Falls back to resolving the path against the document base URI.
 */
export function resolveHostWorldInfoModuleUrl(win: Record<string, unknown> | null): string | null {
  if (!win) return null;
  try {
    const performanceObj = isRecord(win['performance']) ? win['performance'] : null;
    const getEntriesByType = performanceObj ? performanceObj['getEntriesByType'] : undefined;
    if (typeof getEntriesByType === 'function') {
      const entries: unknown = (getEntriesByType as (type: string) => unknown).call(performanceObj, 'resource');
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (!isRecord(entry)) continue;
          const name = typeof entry['name'] === 'string' ? entry['name'] : '';
          if (MODULE_URL_RE.test(name)) return name;
        }
      }
    }
    const doc = isRecord(win['document']) ? win['document'] : null;
    const baseUri = doc && typeof doc['baseURI'] === 'string' ? doc['baseURI'] : null;
    if (baseUri) {
      return new URL(MODULE_PATH, baseUri).href;
    }
  } catch {
    return null;
  }
  return null;
}

function isSameRealmAsHost(win: Record<string, unknown>): boolean {
  try {
    return typeof window !== 'undefined' && (win as unknown) === (window as unknown);
  } catch {
    return false;
  }
}

function validateModule(candidate: unknown, contextLoadWorldInfo: unknown): HostWorldInfoModule | null {
  if (!isRecord(candidate)) return null;
  if (typeof candidate['charUpdateAddAuxWorld'] !== 'function') return null;
  if (!isRecord(candidate['world_info'])) return null;
  if (typeof candidate['loadWorldInfo'] !== 'function') return null;
  if (typeof contextLoadWorldInfo !== 'function' || candidate['loadWorldInfo'] !== contextLoadWorldInfo) {
    return null;
  }
  return candidate as unknown as HostWorldInfoModule;
}

/**
 * Loads and identity-verifies the host world-info module. Returns `null`
 * (never throws) when any safety constraint fails so the next call may retry.
 */
export async function loadVerifiedHostWorldInfoModule(
  win: Record<string, unknown> | null,
  contextLoadWorldInfo: unknown,
  options: LoadVerifiedWorldInfoModuleOptions = {},
): Promise<HostWorldInfoModule | null> {
  if (!win) return null;
  const useCustomImporter = typeof options.importer === 'function';
  if (!useCustomImporter && !isSameRealmAsHost(win)) return null;
  const url = resolveHostWorldInfoModuleUrl(win);
  if (!url) return null;
  try {
    const importer = useCustomImporter ? (options.importer as HostWorldInfoModuleImporter) : defaultImporter;
    const candidate: unknown = await importer(url);
    return validateModule(candidate, contextLoadWorldInfo);
  } catch {
    return null;
  }
}
