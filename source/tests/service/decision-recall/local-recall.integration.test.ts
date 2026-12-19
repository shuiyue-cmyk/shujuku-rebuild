import { afterEach, expect, it, vi } from 'vitest';
import {
  _set_currentJsonTableData_ACU, _set_settings_ACU, currentJsonTableData_ACU,
  settings_ACU, shouldProcessSummaryVectorIndexForGeneration_ACU,
} from '../../../src/service/runtime/state-manager';
import { runDecisionRecallWithUI_ACU } from '../../../src/presentation/components/decision-recall-ui';
import { isDecisionRecallPlotTask_ACU, runDecisionRecallForPlotTask_ACU } from '../../../src/service/decision-recall/decision-recall-plot-task';

vi.mock('../../../src/presentation/theme/toast', () => ({ showToastr_ACU: vi.fn() }));
vi.mock('../../../src/service/flight-mode/flight-mode-state', async importOriginal => ({
  ...await importOriginal<object>(), isFlightModeActive_ACU: () => false,
}));

const originalSettings = settings_ACU;
const originalData = currentJsonTableData_ACU;
afterEach(() => {
  vi.unstubAllGlobals();
  _set_settings_ACU(originalSettings);
  _set_currentJsonTableData_ACU(originalData);
});

it('离线运行两个入口，匹配别名并仅注入编码，切换聊天后不沿用旧结果', async () => {
  const request = vi.fn().mockRejectedValue(new Error('offline'));
  vi.stubGlobal('fetch', request);
  const config = {
    enabled: true, engine: 'local', mode: 'standalone', localFixedCount: 0, contextAiFloors: 0,
    replacePlotRecallTasks: true, directive: '$8\n{{recall}}', provider: 'openrouter', openrouterApiKey: 'test',
  };
  _set_settings_ACU({ decisionRecallSettings: config, summaryVectorIndexModeDefault: true });
  const chat = {
    sheet_0: { name: '纪要表', content: [['row_id', '纪要', '编码索引'], ['1', '林晚送来银表', 'AM0020'], ['2', '下雪了', 'AM0021']] },
    sheet_1: { name: '人物表', content: [['row_id', '姓名', '别名'], ['1', '林晚', '阿晚']] },
  };
  _set_currentJsonTableData_ACU(chat);
  const input = '阿晚呢？';
  const block = '<recall>\nAM0020\n</recall>';
  expect(shouldProcessSummaryVectorIndexForGeneration_ACU('normal', {}, false)).toBe(false);
  expect(await runDecisionRecallWithUI_ACU(input)).toBe(input + '\n' + block);
  config.mode = 'plot_task';
  const task = { name: '旧日印象', extractTags: 'recall', stage: 3 };
  expect(isDecisionRecallPlotTask_ACU(task)).toBe(true);
  expect(await runDecisionRecallForPlotTask_ACU(task, { userInput: input })).toMatchObject({ kind: 'done', rawResponse: block });
  _set_currentJsonTableData_ACU({ sheet_0: chat.sheet_0 });
  expect(await runDecisionRecallForPlotTask_ACU(task, { userInput: input })).toMatchObject({ kind: 'done', rawResponse: '' });
  expect(request).not.toHaveBeenCalled();
});
