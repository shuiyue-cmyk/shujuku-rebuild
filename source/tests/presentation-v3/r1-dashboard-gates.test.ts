/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest';
import { flush, mountV3 } from './v3-harness';

let resetMount: (() => void) | null = null;
afterEach(() => {
  resetMount?.();
  resetMount = null;
});

describe('R1 feature-gate alignment & DashboardPage lastTracked', () => {
  it('aligns router-store gates for continuation, vector, and plot', async () => {
    const ctx = await mountV3({
      settings: {
        continuationPageEnabled: true,
        continuationSettings: { enabled: false },
        summaryVectorIndexModeDefault: true,
        plotSettings: { enabled: false },
      },
      onRuntimeReady: async runtime => {
        await runtime.services.settings.withWrite(draft => {
          draft.globalMeta.summaryVectorIndexModeGlobal = false;
          draft.globalMeta.plotEnabledGlobal = true;
        });
      },
    });
    resetMount = ctx.mount.__resetAcuV2MountForTests;
    // DashboardPage.vue syncs plot gate from plotStore.enabled on mount; explicitly
    // invoke router-store's authoritative settings reader to verify globalMeta priority.
    ctx.router.syncFeatureGatesFromSettings();

    expect(ctx.router.featureGates['continuation']).toBe(false);
    expect(ctx.router.featureGates['vector-index']).toBe(false);
    expect(ctx.router.featureGates['plot']).toBe(true);
    expect(ctx.errors).toEqual([]);
  });

  it('DashboardPage counts AI floors up to lastFrameMessageIndex and dual-writes continuation/toastMute', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'u1' },
      { is_user: false, is_system: false, mes: 'a1' },
      { is_user: false, is_system: false, role: 'tool', mes: 't1' },
      { is_user: true, is_system: false, mes: 'u2' },
      { is_user: false, is_system: false, mes: 'a2' },
      { is_user: true, is_system: false, mes: 'u3' },
      { is_user: false, is_system: false, mes: 'a3' },
    ];
    const ctx = await mountV3({
      tableData: {
        mate: { type: 'chatSheets', version: 1 },
        sheet_a: {
          uid: 'sheet_a',
          name: '角色表',
          orderNo: 0,
          content: [['row_id', '姓名'], ['r1', '林风']],
        },
      },
      hostContext: { chat },
      onRuntimeReady: runtime => {
        const origGetSessionState = runtime.services.table.getSessionState.bind(runtime.services.table);
        runtime.services.table.getSessionState = () => ({
          ...origGetSessionState(),
          lastFrameMessageIndex: 4,
        });
      },
    });
    resetMount = ctx.mount.__resetAcuV2MountForTests;

    const { useDashboardPage } = await import('../../src/presentation-v2/composables/useDashboardPage');
    const dashboard = useDashboardPage();
    await flush();

    // Up to index 4: a1 (idx 1) and a2 (idx 4) -> 2 AI floors (tool at idx 2 excluded)
    expect(dashboard.tableRows.value[0]?.lastUpdatedAiFloor).toBe(2);
    expect(dashboard.tableRows.value[0]?.unrecorded).toBe(1);

    dashboard.setToggle('continuationPageEnabled', false);
    dashboard.setToggle('toastMuteEnabled', true);
    await flush();

    const sections = ctx.runtime.services.settings.getActiveProfile().sections;
    expect(sections['continuationPageEnabled']).toBe(false);
    expect((sections['continuationSettings'] as Record<string, unknown>)['enabled']).toBe(false);
    expect(sections['toastMuteEnabled']).toBe(true);
    expect((sections['uiPreferences'] as Record<string, unknown>)['toastMuteEnabled']).toBe(true);
    expect(ctx.errors).toEqual([]);
  });
});
