/**
 * Extension entry: global error capture → build badge → single-instance guard →
 * host readiness → pre-applied theme → headless runtime → unified Vue UI.
 */
import {
  checkAndMarkInstance,
  releaseInstanceMark,
  waitForHostReady,
} from './core/host';
import { HOST_READY_TIMEOUT_MS } from './core/constants';
import { classifyGlobalErrorOrigin, normalizeScriptUrl } from './core/utils/error-origin';
import { logError, logWarn } from './core/utils/logger';
import { initializeRuntime } from './services/runtime';
import {
  applySavedThemeToHostSurfaces_ACU,
  bootstrapAcuV2,
} from './presentation-v2/bootstrap';
import { installGlobalBuildBadge_ACU } from './services/ui-bridge/core-bridge';

const GLOBAL_CAPTURE_FLAG = '__ACU_GLOBAL_ERROR_CAPTURE_INSTALLED__';

function readErrorDetail(value: unknown): string {
  if (value instanceof Error) return value.stack || value.message;
  return String(value ?? '');
}

export function installGlobalErrorCapture(): void {
  try {
    const globals = globalThis as unknown as Record<string, unknown>;
    if (globals[GLOBAL_CAPTURE_FLAG]) return;
    globals[GLOBAL_CAPTURE_FLAG] = true;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const ownScriptUrl = normalizeScriptUrl(import.meta.url);

    window.addEventListener('error', (event: ErrorEvent) => {
      try {
        const detail = event?.error instanceof Error
          ? (event.error.stack || event.error.message)
          : (event?.message || '');
        const filename = event?.filename || '';
        const origin = classifyGlobalErrorOrigin(detail, ownScriptUrl, filename);
        if (origin === 'foreign') {
          logWarn('[全局错误] 捕获到宿主或其他扩展的错误（非本扩展）:', event?.message || detail);
          return;
        }
        logError('[全局错误]', event?.message || detail);
      } catch {
        // Error capture must never throw recursively.
      }
    });

    window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
      try {
        const detail = readErrorDetail(event?.reason);
        const origin = classifyGlobalErrorOrigin(detail, ownScriptUrl);
        if (origin === 'foreign') {
          logWarn('[全局错误] 捕获到宿主或其他扩展的未处理 Promise 拒绝（非本扩展）:', detail);
          return;
        }
        logError('[全局错误] 未处理的 Promise 拒绝:', detail);
      } catch {
        // Error capture must never throw recursively.
      }
    });
  } catch {
    // Global error capture is best-effort.
  }
}

export async function extensionMain(): Promise<void> {
  installGlobalErrorCapture();
  try {
    installGlobalBuildBadge_ACU();
  } catch (error) {
    logWarn('数据库扩展', '安装构建水印失败（不影响功能）:', error);
  }
  if (checkAndMarkInstance()) {
    logWarn('数据库扩展', '检测到已有实例运行，跳过初始化。请勿同时安装油猴脚本和本扩展。');
    return;
  }
  const ready = await waitForHostReady(HOST_READY_TIMEOUT_MS);
  if (!ready) {
    releaseInstanceMark();
    logWarn('数据库扩展', '等待宿主（SillyTavern/TauriTavern）就绪超时，初始化中止；已释放实例互斥标记，下次启动可重试。');
    return;
  }
  try {
    applySavedThemeToHostSurfaces_ACU();
  } catch (error) {
    logWarn('数据库扩展', '启动时应用主题失败，使用默认配色:', error);
  }
  await initializeRuntime();
  bootstrapAcuV2();
}

try {
  installGlobalErrorCapture();
} catch {
  // Module-load-time capture installation is best-effort.
}

extensionMain().catch((error) => {
  try {
    logError('数据库扩展', `初始化失败: ${error instanceof Error ? error.stack || error.message : String(error)}`);
  } catch {
    // ignore secondary failures
  }
});
