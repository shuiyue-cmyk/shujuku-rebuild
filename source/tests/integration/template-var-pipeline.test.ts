import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockSettings, mockCurrentJsonTableDataRef } = vi.hoisted(() => ({
  mockSettings: {
    dataIsolationEnabled: false,
    dataIsolationCode: '',
  } as any,
  mockCurrentJsonTableDataRef: {
    value: {
      sheet_0: {
        name: '背包物品表',
        content: [['row_id', '物品名', '数量'], ['1', '铁剑', '3'], ['2', '药水', '10']],
        sourceData: { note: '背包' },
      },
    } as any,
  },
}));

vi.mock('../../src/service/runtime/state-manager', () => ({
  get currentJsonTableData_ACU() { return mockCurrentJsonTableDataRef.value; },
  settings_ACU: mockSettings,
  getCurrentIsolationKey_ACU: vi.fn(() => ''),
}));

vi.mock('../../src/shared/utils', () => ({
  isSummaryOrOutlineTable_ACU: vi.fn((name: string) => name.includes('纪要')),
  logDebug_ACU: vi.fn(),
  logError_ACU: vi.fn(),
  logWarn_ACU: vi.fn(),
}));

vi.mock('../../src/shared/json-helpers', () => ({
  safeJsonParse_ACU: (json: string, fallback: any) => { try { return JSON.parse(json); } catch { return fallback; } },
  safeJsonStringify_ACU: (obj: any, fallback: string) => { try { return JSON.stringify(obj); } catch { return fallback; } },
}));

vi.mock('../../src/service/table/storage-mode', () => ({
  isSqliteMode: vi.fn(() => false),
  getCurrentStorageMode: vi.fn(() => 'native'),
}));

vi.mock('../../src/service/template/chat-scope', () => ({
  getEffectiveSeedRowsForSheet_ACU: vi.fn(() => []),
  getSortedSheetKeys_ACU: vi.fn((data: any) => data ? Object.keys(data).filter((k: string) => k.startsWith('sheet_')).sort() : []),
}));

import {
  parseRandomTags_ACU,
  replaceRandomVariables_ACU,
  parseCalcTags_ACU,
  replaceCalcVariables_ACU,
  parseMaxTags_ACU,
  parseMinTags_ACU,
  replaceMaxVariables_ACU,
  replaceMinVariables_ACU,
  setTemplateVariableStores_ACU,
} from '../../src/service/runtime/template-vars/var-store-and-tags';

import {
  parseIfBlocksInContent_ACU,
} from '../../src/service/runtime/template-vars/if-block-parser';

beforeEach(() => {
  vi.clearAllMocks();
  setTemplateVariableStores_ACU(null);
});

describe('I3: 模板变量替换管线', () => {

  it('Max/Min 标签解析和替换', () => {
    const context = { allTablesJson: mockCurrentJsonTableDataRef.value };
    const inputMax = '<max id="maxVal" values="5, 10, 3" />最大值是$max:maxVal';
    const parsedMax = parseMaxTags_ACU(inputMax, context);
    const resultMax = replaceMaxVariables_ACU(parsedMax);
    expect(resultMax).toContain('10');

    const inputMin = '<min id="minVal" values="5, 10, 3" />最小值是$min:minVal';
    const parsedMin = parseMinTags_ACU(inputMin, context);
    const resultMin = replaceMinVariables_ACU(parsedMin);
    expect(resultMin).toContain('3');
  });

  it('helper 手动串联：random → calc → if-block 真实数据流', () => {
    const context = { allTablesJson: mockCurrentJsonTableDataRef.value, seedContent: '我拿起了铁剑', plotContent: '' };
    let content = '<random id="bonus" min="1" max="3" /><calc id="base" expr="10" /><if seed="铁剑">攻击力=$calc:base+$random:bonus<else>无装备</if>';

    content = parseRandomTags_ACU(content);
    content = replaceRandomVariables_ACU(content);
    content = parseCalcTags_ACU(content, context);
    content = replaceCalcVariables_ACU(content);
    content = parseIfBlocksInContent_ACU(content, context, 0);

    expect(content).not.toContain('<random');
    expect(content).not.toContain('<calc');
    expect(content).not.toContain('<if');
    expect(content).not.toContain('<else>');
    expect(content).not.toContain('</if>');
    expect(content).not.toContain('$calc:base');
    expect(content).not.toContain('$random:bonus');
    expect(content).toMatch(/攻击力=10\+[1-3]/);
    expect(content).not.toContain('无装备');

    const miss = parseIfBlocksInContent_ACU(
      '前置说明<if seed="铁剑">攻击力=12<else>无装备</if>',
      { seedContent: '空手而归', plotContent: '' },
      0,
    );
    expect(miss).toBe('前置说明无装备');
  });
});