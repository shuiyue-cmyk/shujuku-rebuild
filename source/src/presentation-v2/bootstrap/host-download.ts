/**
 * 新版界面共用的下载入口。
 * 下载节点挂到宿主文档，确保嵌入环境能启动下载。
 * 延迟释放对象地址，避免 WebView2 等内核取消刚开始的下载。
 */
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

export interface HostFilePickOptions_ACU {
  accept?: string;
  onFile: (file: File) => void | Promise<void>;
}

/**
 * 统一的文件选择入口：由宿主适配层创建一次性 file input，
 * 避免旧入口或业务页自行操作 document.createElement('input')。
 */
export function pickFileFromHost_ACU(options: HostFilePickOptions_ACU): void {
  const doc = getAcuHostDocument();
  const input = doc.createElement('input');
  input.type = 'file';
  if (options.accept) input.accept = options.accept;
  input.onchange = (event: Event) => {
    const file = (event.target as HTMLInputElement | null)?.files?.[0];
    if (!file) return;
    void options.onFile(file);
  };
  input.click();
}
