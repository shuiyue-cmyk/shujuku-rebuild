export type GlobalErrorOrigin_ACU = 'own' | 'foreign' | 'unknown';

export function normalizeScriptUrl_ACU(url: unknown): string {
  const text = String(url || '').trim();
  if (!text) return '';
  return text.replace(/[?#].*$/, '');
}

export function classifyGlobalErrorOrigin_ACU(detail: unknown, ownScriptUrl: string): GlobalErrorOrigin_ACU {
  const text = String(detail || '');
  if (!ownScriptUrl || !text) return 'unknown';
  if (text.includes(ownScriptUrl)) return 'own';
  return /[a-z][a-z0-9+.-]*:\/\/|blob:/i.test(text) ? 'foreign' : 'unknown';
}
