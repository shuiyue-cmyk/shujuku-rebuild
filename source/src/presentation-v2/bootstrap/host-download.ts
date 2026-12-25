/**
 * 新版界面共用的下载入口。
 * 下载节点挂到宿主文档，确保嵌入环境能启动下载。
 * 延迟释放对象地址，避免 WebView2 等内核取消刚开始的下载。
 */
import { getAcuHostDocument } from './host-document';

/** WebView2 can cancel a just-started download when the blob URL is revoked
 *  too eagerly; keep the URL alive well past click initiation. */
export const DOWNLOAD_REVOKE_DELAY_MS_ACU = 3000;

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
