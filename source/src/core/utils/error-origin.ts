/**
 * Global error origin classification.
 *
 * Window-level error listeners see every uncaught error in the host page,
 * including host code and other extensions. Match stack-frame script URLs
 * against this plugin's script URL so foreign failures can be downgraded.
 */

export type GlobalErrorOrigin = 'own' | 'foreign' | 'unknown';

const SCHEME_URL = /[a-z][a-z0-9+.-]*:\/\/|blob:/i;
const SCHEME_PREFIXED_FILENAME = /^(?:[a-z][a-z0-9+.-]*:\/\/|blob:)/i;

/** Strips query string and fragment because hosts may append cache-busting params. */
export function normalizeScriptUrl(url: unknown): string {
  const text = String(url || '').trim();
  if (!text) return '';
  return text.replace(/[?#].*$/, '');
}

function decodeUriSafe(text: string): string {
  try {
    return decodeURI(text);
  } catch {
    return text;
  }
}

function extractScriptLocations(detail: unknown, filename?: string): string[] {
  const locations: string[] = [];
  if (filename && SCHEME_PREFIXED_FILENAME.test(filename)) locations.push(filename);
  for (const line of String(detail || '').split('\n')) {
    if (!/^\s*at\s/.test(line) && !/^[^()]*@(?:[a-z][a-z0-9+.-]*:\/\/|blob:)/i.test(line.trim())) continue;
    const match = /(?:[a-z][a-z0-9+.-]*:\/\/|blob:).*?(?=:\d+(?::\d+)?\)?\s*$)/i.exec(line);
    if (match) locations.push(match[0]);
  }
  return locations;
}

export function classifyGlobalErrorOrigin(
  detail: unknown,
  ownScriptUrl: string,
  filename?: string,
): GlobalErrorOrigin {
  if (!ownScriptUrl) return 'unknown';
  const own = decodeUriSafe(normalizeScriptUrl(ownScriptUrl));
  const locations = extractScriptLocations(detail, filename);
  // A stack line that carries an own URL anywhere still proves involvement.
  if (locations.some((location) => decodeUriSafe(normalizeScriptUrl(location)) === own)) return 'own';
  return locations.length > 0 ? 'foreign' : 'unknown';
}
