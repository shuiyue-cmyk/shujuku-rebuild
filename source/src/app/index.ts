export * from './contracts';
export * from './runtime';
export * from './api';

import type { AutoCardUpdaterPublicApi, UdbAppRuntime, UdbAppServices, UiLauncherHooks } from './contracts';
import { createUdbAppRuntime, type CreateUdbAppOptions } from './runtime/bootstrap-container';
import { createAutoCardUpdaterApi } from './api/create-public-api';

/**
 * Convenience top-level factory that wires the full UnbirthDB vnext runtime
 * together with the complete 112-method `AutoCardUpdaterAPI` facade.
 */
export function createUdbApp(options: CreateUdbAppOptions = {}): UdbAppRuntime {
  let apiDisposer: (() => void) | null = null;

  const publicApiFactory =
    options.publicApiFactory ??
    ((services: UdbAppServices, uiLauncher: UiLauncherHooks): AutoCardUpdaterPublicApi => {
      if (apiDisposer) {
        apiDisposer();
        apiDisposer = null;
      }
      const created = createAutoCardUpdaterApi(services, uiLauncher);
      apiDisposer = created.dispose;
      return created.api;
    });

  const runtime = createUdbAppRuntime({
    ...options,
    publicApiFactory,
  });

  const originalDispose = runtime.dispose.bind(runtime);
  return {
    container: runtime.container,
    services: runtime.services,
    getStatus: () => runtime.getStatus(),
    start: () => runtime.start(),
    getPublicApi: () => runtime.getPublicApi(),
    setUiLauncherHooks: (hooks: UiLauncherHooks) => runtime.setUiLauncherHooks(hooks),
    dispose: async (): Promise<void> => {
      try {
        if (apiDisposer) {
          apiDisposer();
          apiDisposer = null;
        }
      } finally {
        await originalDispose();
      }
    },
  };
}
