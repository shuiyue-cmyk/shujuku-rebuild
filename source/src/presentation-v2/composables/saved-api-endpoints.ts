
export interface SavedApiEndpointSource_ACU {
  name: string;
  apiConfig?: { url?: string } | null;
}

export interface SavedApiEndpoint_ACU {
  id: string;
  url: string;
  label: string;
}

export const SAVED_API_ENDPOINT_MANUAL_ACU = '';

const MAX_LABEL_PRESET_NAMES_ACU = 2;

function normalizeEndpoint_ACU(url: string): string {
  return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}

export function collectSavedApiEndpoints_ACU(presets: readonly SavedApiEndpointSource_ACU[]): SavedApiEndpoint_ACU[] {
  const groups = new Map<string, { url: string; names: string[] }>();
  for (const preset of presets || []) {
    const url = String(preset?.apiConfig?.url || '').trim();
    if (!url) continue;
    const id = normalizeEndpoint_ACU(url);
    const group = groups.get(id);
    if (group) group.names.push(preset.name);
    else groups.set(id, { url, names: [preset.name] });
  }
  return [...groups.entries()].map(([id, group]) => {
    const shown = group.names.slice(0, MAX_LABEL_PRESET_NAMES_ACU).join('、');
    const more = group.names.length > MAX_LABEL_PRESET_NAMES_ACU ? ` 等 ${group.names.length} 个` : '';
    const address = group.url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    return { id, url: group.url, label: `${address}（来自：${shown}${more}）` };
  });
}

export function matchSavedApiEndpoint_ACU(endpoints: readonly SavedApiEndpoint_ACU[], url: string): SavedApiEndpoint_ACU | null {
  const id = normalizeEndpoint_ACU(url);
  if (!id) return null;
  return endpoints.find(endpoint => endpoint.id === id) || null;
}
