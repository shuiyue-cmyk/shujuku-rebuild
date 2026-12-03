/**
 * dev-options-store — 遗留的旧版附加提示词字段已被移至 API 预设，不再由本 store 持有或回写。
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const STORAGE_KEY = 'acu_v2_ui_state';

async function freshImport() {
  vi.resetModules();
  const [store, pinia] = await Promise.all([
    import('../../../src/presentation-v2/stores/dev-options-store'),
    import('pinia'),
  ]);
  pinia.setActivePinia(pinia.createPinia());
  return store.useDevOptionsStore;
}

beforeEach(() => {
  localStorage.clear();
});

describe('dev-options-store：旧版附加提示词字段剥离', () => {
  it('存在遗留 scopeGuardPrompt / extraPrompts / scopeGuardTargets 存量时忽略并在下次保存时自清', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        devOptions: {
          developerOptionsEnabled: true,
          scopeGuardPrompt: true,
          extraPrompts: { scopeGuard: true, safetyReview: true },
          scopeGuardTargets: { fill: true, plot: true },
        },
      }),
    );

    const useStore = await freshImport();
    const store = useStore();
    expect('scopeGuardPrompt' in store.$state).toBe(false);
    expect('extraPrompts' in store.$state).toBe(false);
    expect('scopeGuardTargets' in store.$state).toBe(false);

    store.setPlotAdvanced(true);
    const persisted = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}').devOptions;
    expect(persisted.plotAdvanced).toBe(true);
    expect('scopeGuardPrompt' in persisted).toBe(false);
    expect('extraPrompts' in persisted).toBe(false);
    expect('scopeGuardTargets' in persisted).toBe(false);
  });
});
