/**
 * Downloads go through an anchor in the host document so embedded WebViews
 * start the download reliably. Object URLs are revoked after a delay to avoid
 * cancelling an in-flight download (WebView2 and mobile WebKit).
 */
import { getHostDocument } from './host-document';

export const DOWNLOAD_REVOKE_DELAY_MS = 1000;

export function downloadTextFile(
  filename: string,
  content: string,
  mimeType = 'application/json',
): void {
  const doc = getHostDocument();
  const blob = new Blob([content], { type: mimeType });
  const urlApi = doc.defaultView?.URL ?? URL;
  const url = urlApi.createObjectURL(blob);
  const anchor = doc.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  const parent = doc.body ?? doc.documentElement;
  parent.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => {
      try {
        urlApi.revokeObjectURL(url);
      } catch {
        // URL already revoked or environment torn down.
      }
    }, DOWNLOAD_REVOKE_DELAY_MS);
  }
}

export const downloadText = downloadTextFile;

export function downloadJsonFile(filename: string, data: unknown): void {
  downloadTextFile(filename, JSON.stringify(data, null, 2), 'application/json');
}

export const downloadJson = downloadJsonFile;
