import { describe, expect, it, vi } from 'vitest';
import { createEmptySheet, type TableCatalog, type TableRow } from '@core/table-model';
import type {
  ISettingsDomain,
  ProfileSettingsState,
} from '@domain/contracts';
import type { PlotTaskLike } from '@domain/m4-contracts';
import {
  RECALL_SETTINGS_SECTION_KEY,
  RecallDomainService,
  buildDecisionRecallFinalMessage,
  buildRecallPlotTaskResponse,
  buildRecallTagBlock,
  canPlotTaskUseRecall,
  cleanFloorTextForRecall,
  splitCsvTags,
} from '@domain/recall';

function makeCatalog(rows: TableRow[]): TableCatalog {
  const sheet = createEmptySheet({ uid: 'sheet_summary', name: '纪要表', orderNo: 0 });
  sheet.content = rows;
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
    sheet_summary: sheet,
  };
}

function makeSettingsDomain(recallSection: Record<string, unknown>): ISettingsDomain {
  const profile: ProfileSettingsState = {
    version: 1,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: {
      enabled: true,
      updateFrequency: 1,
      floorThreshold: 0,
      tokenThreshold: 0,
      minResponseLength: 0,
      skipFloors: 0,
      batchSize: 2,
    },
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    sections: {
      [RECALL_SETTINGS_SECTION_KEY]: recallSection,
    },
  };

  return {
    load: vi.fn(),
    getSnapshot: vi.fn(),
    getActiveProfile: () => profile,
    getActiveIsolationCode: () => '',
    withWrite: vi.fn(),
    resolveApiPreset: () => null,
    listApiPresets: () => [],
    upsertApiPreset: vi.fn(),
    deleteApiPreset: vi.fn(),
    switchIsolationCode: vi.fn(),
    listTemplatePresets: () => [],
    upsertTemplatePreset: vi.fn(),
    deleteTemplatePreset: vi.fn(),
    getActiveTemplateJson: () => '',
    subscribe: () => () => {},
    dispose: () => {},
  };
}

describe('recall-plot-bridge & RecallDomainService', () => {
  describe('plot recall-task eligibility', () => {
    it('splits CSV tags with ASCII and fullwidth commas', () => {
      expect(splitCsvTags(' recall , plot ， ')).toEqual(['recall', 'plot']);
      expect(splitCsvTags('')).toEqual([]);
      expect(splitCsvTags(null)).toEqual([]);
    });

    it('accepts a single recall tag regardless of task name, stage, or casing', () => {
      expect(canPlotTaskUseRecall({
        name: '随便什么名字',
        stage: 7,
        enabled: true,
        extractTags: 'recall',
        extractInjectTags: '',
      })).toBe(true);

      expect(canPlotTaskUseRecall({
        name: 'Memory Selector',
        stage: 2,
        extractTags: '  Recall  ',
        extractInjectTags: 'RECALL',
      })).toBe(true);
    });

    it('rejects tasks with extra write tags, non-recall tags, or disabled status', () => {
      expect(canPlotTaskUseRecall(null)).toBe(false);
      expect(canPlotTaskUseRecall(undefined)).toBe(false);
      expect(canPlotTaskUseRecall({
        enabled: false,
        extractTags: 'recall',
      })).toBe(false);
      expect(canPlotTaskUseRecall({
        enabled: true,
        extractTags: 'recall, plot',
      })).toBe(false);
      expect(canPlotTaskUseRecall({
        enabled: true,
        extractTags: 'recall',
        extractInjectTags: 'recall, outline',
      })).toBe(false);
      expect(canPlotTaskUseRecall({
        enabled: true,
        extractTags: 'outline',
      })).toBe(false);
    });

    it('formats newline-separated tag blocks, final directive message, and cleans AI floor noise', () => {
      expect(buildRecallTagBlock(['AM0001', ' AM0005 ', 'AM0001', 'BAD<TAG>'])).toBe(
        '<recall>\nAM0001\nAM0005\n</recall>',
      );
      expect(buildRecallTagBlock([])).toBe('');

      const finalMsg = buildDecisionRecallFinalMessage(
        '用户输入：\n<本轮用户输入>\n$8\n</本轮用户输入>\n{{recall}}',
        '推开木门',
        ['AM0001', 'AM0005'],
      );
      expect(finalMsg).toContain('<本轮用户输入>\n推开木门\n</本轮用户输入>');
      expect(finalMsg).toContain('<recall>\nAM0001\nAM0005\n</recall>');

      const cleaned = cleanFloorTextForRecall(
        '<thinking>推理</thinking><UpdateVariable>x=1</UpdateVariable><div class="stat">正文内容</div>',
      );
      expect(cleaned).toBe('正文内容');

      const taskKeepEmpty: PlotTaskLike = {
        extractTags: 'Recall',
        allowEmptyTags: true,
      };
      const taskDropEmpty: PlotTaskLike = {
        extractTags: 'Recall',
        allowEmptyTags: false,
      };

      expect(buildRecallPlotTaskResponse(taskKeepEmpty, ['AM0002'])).toBe('<Recall>\nAM0002\n</Recall>');
      expect(buildRecallPlotTaskResponse(taskKeepEmpty, [])).toBe('<Recall></Recall>');
      expect(buildRecallPlotTaskResponse(taskDropEmpty, [])).toBe('');
    });
  });

  describe('RecallDomainService', () => {
    const sampleCatalog = makeCatalog([
      ['row_id', '编码索引', '概要', '纪要', '召回标签'],
      ['r1', 'AM0001', '码头密约', '两人在深夜码头立下约定', '码头, 约定'],
      ['r2', 'AM0002', '茶馆闲聊', '喝茶看雨', '茶馆'],
      ['r3', 'AM0003', '最新事件', '刚抵达北境关口', '北境'],
    ]);

    it('returns disabled when master switch is off and dryRun is false', async () => {
      const settings = makeSettingsDomain({ enabled: false, engine: 'local' });
      const service = new RecallDomainService({ settings });

      expect(service.isStandaloneActive()).toBe(false);
      expect(service.isReplacingPlotTasks()).toBe(false);
      expect(service.shouldPauseVectorAutoRecall()).toBe(false);

      const res = await service.runRecall({
        userInput: '码头',
        catalog: sampleCatalog,
      });
      expect(res.status).toBe('disabled');
      expect(res.selected).toEqual([]);
      expect(res.formattedBlock).toBe('');
    });

    it('supports dryRun test recall even when enabled is false without mutating settings', async () => {
      const settings = makeSettingsDomain({
        enabled: false,
        engine: 'local',
        localFixedCount: 1,
        maxRecallCount: 5,
      });
      const service = new RecallDomainService({ settings });

      const res = await service.runRecall({
        userInput: '还记得码头上的誓言吗',
        catalog: sampleCatalog,
        dryRun: true,
      });

      expect(res.status).toBe('ok');
      expect(res.engine).toBe('local');
      expect(res.codes).toEqual(['AM0001', 'AM0003']);
      expect(res.formattedBlock).toContain('<recall>\nAM0001\nAM0003\n</recall>');
      expect(res.formattedBlock).toContain('<本轮用户输入>\n还记得码头上的誓言吗\n</本轮用户输入>');
      expect(settings.withWrite).not.toHaveBeenCalled();
    });

    it('runForPlotTask formats recalled codes and handles allowEmptyTags & abort', async () => {
      const settings = makeSettingsDomain({
        enabled: true,
        engine: 'local',
        mode: 'plot_replace',
        replacePlotRecallTasks: true,
        localFixedCount: 0,
        maxRecallCount: 5,
      });
      const service = new RecallDomainService({ settings });

      expect(service.isStandaloneActive()).toBe(false);
      expect(service.isReplacingPlotTasks()).toBe(true);
      expect(service.shouldPauseVectorAutoRecall()).toBe(true);
      expect(service.canReplacePlotTask({ extractTags: 'recall', enabled: true })).toBe(true);

      const task: PlotTaskLike = {
        id: 't1',
        name: '纪要检索',
        enabled: true,
        extractTags: 'Recall',
        allowEmptyTags: true,
      };

      const hitOutcome = await service.runForPlotTask(task, {
        userInput: '北境',
        catalog: sampleCatalog,
      });
      expect(hitOutcome.kind).toBe('done');
      if (hitOutcome.kind === 'done') {
        expect(hitOutcome.rawResponse).toBe('<Recall>\nAM0003\n</Recall>');
        expect(hitOutcome.result.codes).toEqual(['AM0003']);
      }

      const emptyOutcome = await service.runForPlotTask(task, {
        userInput: '完全不存在的关键词XYZ',
        catalog: sampleCatalog,
      });
      expect(emptyOutcome.kind).toBe('done');
      if (emptyOutcome.kind === 'done') {
        expect(emptyOutcome.rawResponse).toBe('<Recall></Recall>');
        expect(emptyOutcome.result.status).toBe('empty');
      }

      const controller = new AbortController();
      controller.abort();
      const abortOutcome = await service.runForPlotTask(task, {
        userInput: '北境',
        catalog: sampleCatalog,
        signal: controller.signal,
      });
      expect(abortOutcome).toEqual({ kind: 'aborted' });
    });

    it('degrades to fixed rows (not error) when model engine runs with default_preset without injected aiGateway', async () => {
      const settings = makeSettingsDomain({
        enabled: true,
        engine: 'model',
        provider: 'default_preset',
        maxRecallCount: 0,
      });
      const service = new RecallDomainService({ settings });

      const res = await service.runRecall({
        userInput: '码头',
        catalog: sampleCatalog,
      });
      // Graceful degradation: fixed rows are kept and the host sends as-is.
      expect(res.status).toBe('ok');
      expect(res.codes).toEqual(['AM0001', 'AM0002', 'AM0003']);
    });

    it('returns graceful skipped (not error) when the chronicle table is missing or empty', async () => {
      const settings = makeSettingsDomain({ enabled: true, engine: 'local' });
      const service = new RecallDomainService({ settings });

      const missing = await service.runRecallDetailed({ userInput: '码头', catalog: null });
      expect(missing.status).toBe('skipped');
      expect(missing.skipped).toBe(true);
      expect(missing.skipReason).toBe('table_unavailable');
      expect(missing.warning).toContain('跳过');
      expect(missing.formattedBlock).toBe('');

      const legacy = await service.runRecall({ userInput: '码头', catalog: null });
      expect(legacy.status).toBe('empty');
      expect(legacy.skipped).toBe(true);

      const headerOnly = makeCatalog([['row_id', '编码索引', '概要', '纪要', '召回标签']]);
      const empty = await service.runRecallDetailed({ userInput: '码头', catalog: headerOnly });
      expect(empty.status).toBe('skipped');
      expect(empty.skipReason).toBe('no_rows');
    });

    it('stops cleanly after dispose()', async () => {
      const settings = makeSettingsDomain({ enabled: true, engine: 'local' });
      const service = new RecallDomainService({ settings });
      service.dispose();

      const res = await service.runRecall({
        userInput: '码头',
        catalog: sampleCatalog,
      });
      expect(res.status).toBe('disabled');
    });
  });
});
