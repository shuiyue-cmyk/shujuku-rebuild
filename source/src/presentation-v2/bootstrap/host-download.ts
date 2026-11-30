import { getAcuHostDocument } from './host-document';

export const DOWNLOAD_REVOKE_DELAY_MS_ACU = 1000;

export function downloadTextToHost_ACU(filename: string, text: string, type = 'application/json'): void {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const doc = getAcuHostDocument();
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  doc.body.appendChild(a);
  a.click();
  doc.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_REVOKE_DELAY_MS_ACU);
}

export function downloadJsonToHost_ACU(filename: string, data: unknown): void {
  downloadTextToHost_ACU(filename, JSON.stringify(data, null, 2));
}
