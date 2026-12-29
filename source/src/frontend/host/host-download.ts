import { getFrontendHostDocument } from './host-document';

export function downloadTextFile(filename: string, content: string, mime = 'application/json;charset=utf-8'): boolean {
  try {
    const doc = getFrontendHostDocument();
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = doc.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    doc.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}
