
import { checkAndMarkInstance, releaseInstanceMark } from './shared/runtime-env';

import './shared/constants';
import './shared/env';
import './shared/utils';
import './shared/json-helpers';
import './shared/html-helpers';
import './shared/text-optimization';

import './shared/data-constants';
import './shared/idb-import-temp';
import './data/storage/tavern-storage';
import './data/storage/chat-history';
import './shared/defaults';
import './shared/defaults-json.js';
import './data/storage/config-storage';
import './data/repositories/profile-repo';
import './data/repositories/isolation-repo';

import './service/settings/settings-service';
import './service/ai/api-call';
import './service/ai/prompt-builder';
import './service/worldbook/pipeline';
import './service/worldbook/injection-engine';
import './service/runtime/state-manager';
import './service/runtime/helpers-remaining';
import './service/template/chat-scope';
import './service/optimization/content-optimization';

import './presentation/triggers/update-process';
import './presentation/bootstrap/init';
import './presentation/bootstrap/api-registry';
import './presentation/theme/toast';
import './presentation/components/status-display';
import './presentation/components/optimization-ui';
import './presentation/triggers/update-trigger';
import './presentation/triggers/data-admin-ui';
import './presentation/triggers/settings-ui-sync';

import { mainInitialize_ACU } from './presentation/bootstrap/init';
import { installGlobalBuildBadge_ACU } from './presentation/bootstrap/install-build-badge';
import { applySavedThemeToHostSurfaces_ACU, bootstrapAcuV2 } from './presentation-v2/bootstrap';
import { logDebug_ACU, logError_ACU, logWarn_ACU } from './shared/utils';
import { waitForAcuHostReady } from './shared/host-bridge';
import { classifyGlobalErrorOrigin_ACU, normalizeScriptUrl_ACU } from './shared/global-error-origin';

async function waitForHostApi(maxWaitMs = 15000): Promise<boolean> {
  return waitForAcuHostReady(maxWaitMs);
}

function installGlobalErrorCapture(): void {
  const g = globalThis as any;
  if (g.__ACU_GLOBAL_ERROR_CAPTURE_INSTALLED__) return;
  g.__ACU_GLOBAL_ERROR_CAPTURE_INSTALLED__ = true;

  const fmt = (err: unknown): string =>
    err instanceof Error ? err.stack || `${err.name}: ${err.message}` : String(err);
  const ownScriptUrl = normalizeScriptUrl_ACU(import.meta.url);

  const record = (label: string, detail: string, origin: string): void => {
    if (classifyGlobalErrorOrigin_ACU(origin, ownScriptUrl) === 'foreign') {
      logWarn_ACU(`[全局][宿主/其他扩展] ${label}（调用链不含本插件，仅记录备查）: ${detail}`);
      return;
    }
    logError_ACU(`[全局] ${label}: ${detail}`);
  };

  g.addEventListener?.('error', (event: ErrorEvent) => {
    try {
      const detail = event.error ? fmt(event.error) : `（资源加载失败）${event.message || event.filename || ''}`;
      record('未捕获异常', detail, `${detail}\n${event.filename || ''}`);
    } catch {  }
  });

  g.addEventListener?.('unhandledrejection', (event: PromiseRejectionEvent) => {
    try {
      const detail = fmt(event.reason);
      record('未处理 Promise 拒绝', detail, detail);
    } catch {  }
  });
}

async function extensionMain() {
    installGlobalErrorCapture();
    try { installGlobalBuildBadge_ACU(); } catch {  }
    if (checkAndMarkInstance()) {
        logWarn_ACU('[插件启动] 检测到已有实例运行，跳过初始化。请勿同时安装油猴脚本和本扩展。');
        return;
    }

    const ready = await waitForHostApi();
    if (!ready) {
        releaseInstanceMark();
        logWarn_ACU('[插件启动] 等待宿主（SillyTavern/TauriTavern）就绪超时，初始化中止；已释放实例互斥标记，下次启动可重试。');
        return;
    }

    logDebug_ACU('[插件启动] 宿主 API 已就绪，开始初始化...');
    applySavedThemeToHostSurfaces_ACU();
    mainInitialize_ACU();
    bootstrapAcuV2();
}

try { installGlobalErrorCapture(); } catch {  }

extensionMain().catch(error => {
    logError_ACU(`[插件启动] 初始化失败: ${error instanceof Error ? error.stack || error.message : String(error)}`);
});
