/**
 * src/entry-extension.ts — Standard SillyTavern / TauriTavern extension entry
 * bootstrapped cleanly onto the UnbirthDB vnext runtime.
 *
 * - Zero legacy imports from `./shared`, `./data`, `./service`, or `./presentation`.
 * - Zero side-effect-only imports.
 * - Zero polling of TavernHelper (only awaits SillyTavern / TauriTavern host readiness).
 * - Explicit ordered startup: mutex → error capture → host wait → runtime & ui-bridge
 *   → theme/badge/v2 shell → `runtime.start()` (settings migration → SQLite → chat session
 *   → HostEventRouter & CompletionCompatController → `window.AutoCardUpdaterAPI`).
 */

import {
  applySavedThemeToHostSurfaces_ACU,
  bootstrapAcuV2,
} from './presentation-v2/bootstrap';
import { createUdbApp } from './app';
import {
  ACU_INSTANCE_FLAG,
  UiApiCallLogStore,
  UiLogBuffer,
  UiSurfaceRegistry,
  bindUiBridge,
  classifyErrorOrigin,
  createUiLogger,
  installGlobalBuildBadge,
  normalizeScriptUrl,
  notifyTableFillRunEnded,
  notifyTauriVersionIfOutdated,
  readBuildStamp,
  readBuildVersion,
  showHostToast,
  waitForHostReady,
  type ApiCallToolCall,
} from './ui-bridge';

const APP_V2_ROOT_ID = 'acu-app-v2';
const HOST_READY_TIMEOUT_MS = 15_000;
const ERROR_CAPTURE_FLAG = '__ACU_GLOBAL_ERROR_CAPTURE_INSTALLED__';
const topLevelLogBuffer = new UiLogBuffer();

function resolveHostWindow(): Record<string, unknown> {
  try {
    if (typeof window !== 'undefined' && window.top && window.top !== window) {
      // Probe same-origin readability before returning top window.
      void window.top.document;
      return window.top as unknown as Record<string, unknown>;
    }
  } catch {
    // Cross-origin frame: fall back to current window.
  }
  if (typeof window !== 'undefined') {
    return window as unknown as Record<string, unknown>;
  }
  return globalThis as unknown as Record<string, unknown>;
}

function isPreviousInstanceDomRootAlive(hostWin: Record<string, unknown>): boolean {
  try {
    const doc = hostWin['document'] as Document | undefined;
    if (!doc || typeof doc.getElementById !== 'function') {
      return true;
    }
    return Boolean(doc.getElementById(APP_V2_ROOT_ID));
  } catch {
    return true;
  }
}

function checkAndMarkInstance(hostWin: Record<string, unknown>, logBuffer: UiLogBuffer): boolean {
  if (hostWin[ACU_INSTANCE_FLAG]) {
    if (!isPreviousInstanceDomRootAlive(hostWin)) {
      logBuffer.warn(
        '[插件启动] 检测到历史实例标记，但其 UI 根节点(#acu-app-v2)已不在文档中，判定旧实例已卸载，允许本实例接管。',
      );
      hostWin[ACU_INSTANCE_FLAG] = true;
      return false;
    }
    return true;
  }
  hostWin[ACU_INSTANCE_FLAG] = true;
  return false;
}

function releaseInstanceMark(hostWin: Record<string, unknown>): void {
  try {
    delete hostWin[ACU_INSTANCE_FLAG];
  } catch {
    hostWin[ACU_INSTANCE_FLAG] = false;
  }
}

function formatThrownError(err: unknown): string {
  return err instanceof Error ? err.stack || `${err.name}: ${err.message}` : String(err);
}

/**
 * Installs idempotent global error and unhandledrejection capture routing
 * diagnostics through the explicit `UiLogBuffer`.
 */
function installGlobalErrorCapture(logBuffer: UiLogBuffer): void {
  const g = globalThis as Record<string, unknown> & {
    addEventListener?: typeof window.addEventListener;
  };
  if (g[ERROR_CAPTURE_FLAG]) return;
  g[ERROR_CAPTURE_FLAG] = true;

  const ownScriptUrl = normalizeScriptUrl(import.meta.url);
  const record = (label: string, detail: string, filename?: string): void => {
    if (classifyErrorOrigin(detail, ownScriptUrl, filename) === 'foreign') {
      logBuffer.warn(`[全局][宿主/其他扩展] ${label}（调用链不含本插件，仅记录备查）: ${detail}`);
      return;
    }
    logBuffer.error(`[全局] ${label}: ${detail}`);
  };

  g.addEventListener?.('error', (event: Event) => {
    try {
      const errorEvent = event as ErrorEvent;
      const detail = errorEvent.error
        ? formatThrownError(errorEvent.error)
        : `（资源加载失败）${errorEvent.message || errorEvent.filename || ''}`;
      record('未捕获异常', detail, errorEvent.filename);
    } catch {
      // Never recurse inside the global error handler.
    }
  });

  g.addEventListener?.('unhandledrejection', (event: Event) => {
    try {
      const rejectionEvent = event as PromiseRejectionEvent;
      record('未处理 Promise 拒绝', formatThrownError(rejectionEvent.reason));
    } catch {
      // Never recurse inside the global rejection handler.
    }
  });
}

// Install global error capture at module top level so early bootstrap failures are captured.
installGlobalErrorCapture(topLevelLogBuffer);

// Publish build metadata on the global slot so dynamic readers (Debug export)
// observe the same values the build-badge/watermark path uses. The readers
// themselves use literal dot access so the rollup replace step inlines them.
try {
  const buildGlobals = globalThis as unknown as Record<string, unknown>;
  const buildVersion = readBuildVersion();
  if (buildVersion !== 'unknown') buildGlobals['__ACU_BUILD_VERSION__'] = buildVersion;
  const buildStamp = readBuildStamp();
  if (buildStamp !== 'dev') buildGlobals['__ACU_BUILD_STAMP__'] = buildStamp;
} catch {
  // Build metadata is diagnostic only; never block startup on it.
}

async function extensionMain(): Promise<void> {
  const hostWin = resolveHostWindow();
  const hostDoc = (hostWin['document'] as Document | undefined) ?? null;
  const logBuffer = topLevelLogBuffer;
  const apiCallLogStore = new UiApiCallLogStore();
  const surfaceRegistry = new UiSurfaceRegistry();

  // 1. Single-instance mutex check (allows re-takeover when old #acu-app-v2 root is gone).
  if (checkAndMarkInstance(hostWin, logBuffer)) {
    logBuffer.warn('[插件启动] 检测到已有实例运行，跳过初始化。请勿同时安装油猴脚本和本扩展。');
    return;
  }

  try {
    // 2. Await SillyTavern / TauriTavern host readiness (never polls TavernHelper).
    const ready = await waitForHostReady(hostWin, HOST_READY_TIMEOUT_MS);
    if (!ready) {
      releaseInstanceMark(hostWin);
      logBuffer.warn(
        '[插件启动] 等待宿主（SillyTavern/TauriTavern）就绪超时，初始化中止；已释放实例互斥标记，下次启动可重试。',
      );
      return;
    }

    logBuffer.debug('[插件启动] 宿主 API 已就绪，开始初始化 vnext 运行时...');

    const uiLogger = createUiLogger(logBuffer);

    // 3. Construct vnext application runtime and bind the UI bridge.
    const uiLogIdMap = new Map<string, number>();
    const runtime = createUdbApp({
      getWindow: () => hostWin,
      indexedDb: (hostWin['indexedDB'] as IDBFactory | undefined) ?? globalThis.indexedDB ?? null,
      logger: uiLogger,
      onFillRunEnded: () => {
        notifyTableFillRunEnded();
      },
      onAiCallLog: {
        onStart: event => {
          const bodyObj =
            event.requestBody && typeof event.requestBody === 'object' && !Array.isArray(event.requestBody)
              ? (event.requestBody as Record<string, unknown>)
              : null;
          const reverseProxy = typeof bodyObj?.['reverse_proxy'] === 'string' ? bodyObj['reverse_proxy'] : '';
          const uiId = apiCallLogStore.start({
            channel: event.channel,
            kind: event.kind,
            source: event.source,
            presetName: event.presetName,
            format: event.format,
            stream: event.stream,
            method: event.method,
            url: event.channel === 'tavern' && reverseProxy ? reverseProxy : event.url,
            ...(event.channel === 'tavern' ? { proxyPath: event.url } : {}),
            model: event.model,
            requestHeaders: Object.entries(event.requestHeaders).map(([name, value]) => ({ name, value })),
            requestMessages: event.requestMessages.map(m => {
              const rec = m as unknown as Record<string, unknown>;
              const toolCallsRaw = Array.isArray(rec['toolCalls']) ? rec['toolCalls'] : rec['tool_calls'];
              const toolCallIdRaw =
                typeof rec['toolCallId'] === 'string' ? rec['toolCallId'] : rec['tool_call_id'];
              return {
                role: m.role,
                content: m.content,
                ...(Array.isArray(toolCallsRaw)
                  ? { toolCalls: toolCallsRaw as unknown as ApiCallToolCall[] }
                  : {}),
                ...(typeof toolCallIdRaw === 'string' ? { toolCallId: toolCallIdRaw } : {}),
              };
            }),
            requestBody: event.requestBody,
          });
          uiLogIdMap.set(event.logId, uiId);
        },
        onFinish: event => {
          const uiId = uiLogIdMap.get(event.logId);
          if (uiId === undefined) return;
          uiLogIdMap.delete(event.logId);
          // Cross-wave contract (W1-E domain/ai): the finish event may carry
          // `responseText` / `responseToolCalls`; forward them when present.
          // Until the gateway emits them, `responseRawText` holds the parsed
          // content, so it doubles as the reply-text fallback for previews.
          const finishRec = event as unknown as Record<string, unknown>;
          const responseToolCallsRaw = finishRec['responseToolCalls'];
          const responseText =
            typeof finishRec['responseText'] === 'string'
              ? (finishRec['responseText'] as string)
              : event.responseRawText;
          apiCallLogStore.finish(uiId, {
            status: event.status,
            ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
            ...(responseText !== undefined ? { responseText } : {}),
            ...(Array.isArray(responseToolCallsRaw)
              ? { responseToolCalls: responseToolCallsRaw as unknown as ApiCallToolCall[] }
              : {}),
            ...(event.responseRawText !== undefined ? { responseRawText: event.responseRawText } : {}),
            ...(event.reasoningText !== undefined ? { reasoningText: event.reasoningText } : {}),
            ...(event.usage !== undefined ? { usage: event.usage } : {}),
            ...(event.error !== undefined ? { error: event.error } : {}),
          });
        },
      },
    });
    bindUiBridge(runtime, { logBuffer, apiCallLogStore, surfaceRegistry });

    // 4. Apply saved theme to host surfaces and install the build badge.
    //    (Badge stays hidden until the panel first opens.)
    applySavedThemeToHostSurfaces_ACU();
    try {
      installGlobalBuildBadge(hostDoc);
    } catch {
      // Watermark failure must never block startup.
    }

    // 5. Start runtime FIRST: legacy settings migration → sql.js init → active
    //    chat session (still mounts AutoCardUpdaterAPI even when chat length
    //    is 0 and tracks CHAT_CHANGED) → HostEventRouter &
    //    CompletionCompatController → window.AutoCardUpdaterAPI. The v2 shell
    //    (menu button + surface hooks) is only registered after a successful
    //    start so a failed boot never leaves a clickable button bound to a
    //    half-initialized runtime.
    await runtime.start();

    // 6. Register v2 UI shell & hooks, then run the non-blocking TauriTavern
    //    version gate check AFTER theme/v2 shell mount.
    bootstrapAcuV2();
    void notifyTauriVersionIfOutdated(hostWin, { surfaceRegistry, logger: uiLogger, doc: hostDoc });
  } catch (error: unknown) {
    const detail = formatThrownError(error);
    logBuffer.error(`[插件启动] 初始化失败: ${detail}`);
    try {
      showHostToast(
        {
          kind: 'error',
          text: 'UnbirthDB 初始化失败，功能暂不可用。请打开 Debug 面板导出日志后反馈（启动失败已记入日志）。',
          durationMs: 8_000,
        },
        hostDoc,
      );
    } catch {
      // Toast is best-effort; the log buffer entry above is the durable record.
    }
    releaseInstanceMark(hostWin);
    throw error;
  }
}

extensionMain().catch((error: unknown) => {
  const detail = formatThrownError(error);
  try {
    topLevelLogBuffer.error(`[插件启动] 初始化失败: ${detail}`);
  } catch {
    // Logging must never mask the console report.
  }
  console.error(`[UnbirthDB][插件启动] 初始化失败: ${detail}`);
});
