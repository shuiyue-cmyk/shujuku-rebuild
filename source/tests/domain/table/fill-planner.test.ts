import { describe, expect, it } from 'vitest';
import { createEmptySheet, type TableCatalog } from '@core/table-model';
import type { AutoFillSettings } from '@domain/contracts';
import {
  buildFillGroupPlans,
  buildManualCatchUpWaves,
  evaluateAutoFillEligibility,
} from '@domain/table';

function makeSettings(overrides: Partial<AutoFillSettings> = {}): AutoFillSettings {
  return {
    enabled: true,
    updateFrequency: 1,
    floorThreshold: 0,
    tokenThreshold: 0,
    minResponseLength: 20,
    skipFloors: 0,
    batchSize: 2,
    ...overrides,
  };
}

function makeCatalog(): TableCatalog {
  const chars = createEmptySheet({ uid: 'sheet_chars', name: '角色表', orderNo: 0 });
  chars.updateConfig.updateFrequency = 1;
  chars.updateConfig.batchSize = 2;
  chars.updateConfig.contextDepth = 8;

  const items = createEmptySheet({ uid: 'sheet_items', name: '物品表', orderNo: 1 });
  items.updateConfig.updateFrequency = 2;
  items.updateConfig.batchSize = 2;
  items.updateConfig.contextDepth = 8;

  const chronicle = createEmptySheet({ uid: 'sheet_chronicle', name: '纪要表', orderNo: 2 });
  chronicle.updateConfig.updateFrequency = 1;
  chronicle.updateConfig.batchSize = 1;
  chronicle.updateConfig.contextDepth = 16;

  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
    sheet_chars: chars,
    sheet_items: items,
    sheet_chronicle: chronicle,
  };
}

describe('fill-planner', () => {
  it('gates auto-fill on enabled flag, message role, echo fingerprint, length, and thresholds', () => {
    const catalog = makeCatalog();
    const aiMsg = { name: 'AI', is_user: false, is_system: false, mes: '这是一段足够长的AI回复文本，用于触发自动填表逻辑。' };

    expect(
      evaluateAutoFillEligibility({
        enabled: false,
        latestMessage: aiMsg,
        latestFloorIndex: 5,
        lastFilledFloorIndex: 4,
        recentMessageChars: 200,
        settings: makeSettings(),
        catalog,
      }),
    ).toEqual({ shouldFill: false, reason: 'auto_fill_disabled', eligibleSheetKeys: [] });

    expect(
      evaluateAutoFillEligibility({
        enabled: true,
        latestMessage: { name: 'User', is_user: true, mes: aiMsg.mes },
        latestFloorIndex: 5,
        lastFilledFloorIndex: 4,
        recentMessageChars: 200,
        settings: makeSettings(),
        catalog,
      }),
    ).toEqual({ shouldFill: false, reason: 'non_ai_message', eligibleSheetKeys: [] });

    expect(
      evaluateAutoFillEligibility({
        enabled: true,
        latestMessage: aiMsg,
        latestFloorIndex: 5,
        lastFilledFloorIndex: 4,
        recentMessageChars: 200,
        settings: makeSettings(),
        catalog,
        recentEchoFingerprint: 'fp-123',
        lastEchoFingerprint: 'fp-123',
      }),
    ).toEqual({ shouldFill: false, reason: 'echo_guard_duplicate', eligibleSheetKeys: [] });

    expect(
      evaluateAutoFillEligibility({
        enabled: true,
        latestMessage: { name: 'AI', is_user: false, mes: '太短' },
        latestFloorIndex: 5,
        lastFilledFloorIndex: 4,
        recentMessageChars: 200,
        settings: makeSettings({ minResponseLength: 20 }),
        catalog,
      }),
    ).toEqual({ shouldFill: false, reason: 'response_too_short', eligibleSheetKeys: [] });

    expect(
      evaluateAutoFillEligibility({
        enabled: true,
        latestMessage: aiMsg,
        latestFloorIndex: 2,
        lastFilledFloorIndex: 1,
        recentMessageChars: 200,
        settings: makeSettings({ floorThreshold: 4 }),
        catalog,
      }),
    ).toEqual({ shouldFill: false, reason: 'floor_threshold_not_met', eligibleSheetKeys: [] });
  });

  it('selects only sheets meeting per-sheet updateFrequency', () => {
    const catalog = makeCatalog();
    const aiMsg = { name: 'AI', is_user: false, mes: '这是一段足够长的AI回复文本，用于触发自动填表逻辑。' };

    const deltaOne = evaluateAutoFillEligibility({
      enabled: true,
      latestMessage: aiMsg,
      latestFloorIndex: 5,
      lastFilledFloorIndex: 4,
      recentMessageChars: 400,
      settings: makeSettings({ tokenThreshold: 50 }),
      catalog,
    });
    expect(deltaOne).toEqual({
      shouldFill: true,
      reason: 'eligible',
      eligibleSheetKeys: ['sheet_chars', 'sheet_chronicle'],
    });

    const deltaTwo = evaluateAutoFillEligibility({
      enabled: true,
      latestMessage: aiMsg,
      latestFloorIndex: 6,
      lastFilledFloorIndex: 4,
      recentMessageChars: 400,
      settings: makeSettings({ tokenThreshold: 50 }),
      catalog,
    });
    expect(deltaTwo).toEqual({
      shouldFill: true,
      reason: 'eligible',
      eligibleSheetKeys: ['sheet_chars', 'sheet_items', 'sheet_chronicle'],
    });
  });

  it('groups sheets by updateConfig batchSize and contextDepth', () => {
    const catalog = makeCatalog();
    const plans = buildFillGroupPlans(catalog);
    expect(plans).toEqual([
      {
        groupKey: 'batch:2|depth:8',
        sheetKeys: ['sheet_chars', 'sheet_items'],
        batchSize: 2,
        contextDepth: 8,
      },
      {
        groupKey: 'batch:1|depth:16',
        sheetKeys: ['sheet_chronicle'],
        batchSize: 1,
        contextDepth: 16,
      },
    ]);

    const filtered = buildFillGroupPlans(catalog, ['sheet_items']);
    expect(filtered).toEqual([
      {
        groupKey: 'batch:2|depth:8',
        sheetKeys: ['sheet_items'],
        batchSize: 2,
        contextDepth: 8,
      },
    ]);
  });

  it('builds deterministic manual catch-up waves across sorted AI floor indices', () => {
    const waves = buildManualCatchUpWaves({
      startMessageIndex: 2,
      endMessageIndex: 10,
      sheetKeys: ['sheet_chars', 'sheet_items', 'sheet_chars'],
      batchSize: 2,
      aiMessageIndices: [1, 8, 2, 4, 6, 10, 12, 4],
    });

    expect(waves).toEqual([
      { waveIndex: 0, startMessageIndex: 2, endMessageIndex: 4, sheetKeys: ['sheet_chars', 'sheet_items'] },
      { waveIndex: 1, startMessageIndex: 6, endMessageIndex: 8, sheetKeys: ['sheet_chars', 'sheet_items'] },
      { waveIndex: 2, startMessageIndex: 10, endMessageIndex: 10, sheetKeys: ['sheet_chars', 'sheet_items'] },
    ]);
  });
});
