/**
 * src/entry-frontend.ts — 全新四入口前端独立试用包入口
 *
 * 硬约束：零依赖 presentation/、presentation-v2/、presentation-v3/。
 * 试用期可独立构建到 dist/frontend/index.js；单会话检测旧根节点 #acu-app-v2，避免双前端并跑。
 */
import './shared/constants';
import './shared/env';
import './shared/utils';
import './shared/json-helpers';
import './shared/html-helpers';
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
import './service/template/chat-scope';

import { waitForAcuHostReady } from './shared/host-bridge';
import { logWarn_ACU, logError_ACU } from './shared/utils';
import { bootstrapFrontendApp, FRONTEND_ROOT_ID } from './frontend/index';

const FRONTEND_INSTANCE_FLAG = '__ACU_FRONTEND_V4_LOADED__';

function hasAnotherFrontendRunning(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as any;
  const doc = win.document;
  if (doc?.getElementById?.('acu-app-v2')) {
    logWarn_ACU('[新前端启动] 检测到旧前端 #acu-app-v2 已运行，跳过启动以避免单会话双前端冲突。');
    return true;
  }
  if (win[FRONTEND_INSTANCE_FLAG] && doc?.getElementById?.(FRONTEND_ROOT_ID)) {
    logWarn_ACU('[新前端启动] 检测到新前端实例已运行，跳过重复初始化。');
    return true;
  }
  win[FRONTEND_INSTANCE_FLAG] = true;
  return false;
}

async function startStandaloneFrontend(): Promise<void> {
  if (hasAnotherFrontendRunning()) return;
  const ready = await waitForAcuHostReady(15000);
  if (!ready) {
    if (typeof window !== 'undefined') (window as any)[FRONTEND_INSTANCE_FLAG] = false;
    logWarn_ACU('[新前端启动] 等待宿主就绪超时，已释放标记。');
    return;
  }
  // 设置加载与宿主事件监听统一由 bootstrapFrontendApp() -> installFrontendHostLifecycle() 幂等安装
  bootstrapFrontendApp();
}

startStandaloneFrontend().catch((error) => {
  logError_ACU('[新前端启动] 启动失败:', error);
});
