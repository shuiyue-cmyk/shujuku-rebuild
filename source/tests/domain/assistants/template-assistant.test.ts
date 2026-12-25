import { describe, expect, it } from 'vitest';
import {
  createEmptySheet,
  deepCloneSheet,
  deepCloneTableCatalog,
  type TableCatalog,
  type TableSheet,
} from '@core/table-model';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ITableDomain,
  TableSessionState,
} from '@domain/contracts';
import type { CommitFrameResult } from '@infra/persistence/types';
import {
  parseTemplateOperationsFromAiResponse,
  TemplateAssistantService,
} from '@domain/assistants';

function createBaseCatalog(): TableCatalog {
  const charactersSheet = createEmptySheet({
    uid: 'sheet_characters',
    name: 'Characters',
    headers: ['row_id', 'Name', 'Role'],
    orderNo: 0,
    ddl: 'CREATE TABLE characters (\n  row_id INTEGER PRIMARY KEY,\n  name TEXT,\n  role TEXT\n);',
  });
  charactersSheet.content.push(['1', 'Alice', 'Hero']);

  const inventorySheet = createEmptySheet({
    uid: 'sheet_inventory',
    name: 'Inventory',
    headers: ['row_id', 'Item', 'Count'],
    orderNo: 1,
    ddl: 'CREATE TABLE inventory (\n  row_id INTEGER PRIMARY KEY,\n  item TEXT,\n  count TEXT\n);',
  });
  inventorySheet.content.push(['1', 'Potion', '3']);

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
    sheet_characters: charactersSheet,
    sheet_inventory: inventorySheet,
  };
}

function createFakeAiGateway(responseContent: string): {
  gateway: IAiGateway;
  capturedRequests: AiCompletionRequest[];
} {
  const capturedRequests: AiCompletionRequest[] = [];
  const gateway: IAiGateway = {
    complete: async (request: AiCompletionRequest): Promise<AiCompletionResult> => {
      capturedRequests.push(request);
      return {
        content: responseContent,
        model: 'mock-model',
        protocol: 'openai',
        durationMs: 12,
        logId: 'log_1',
      };
    },
    testConnection: async () => ({ ok: true, latencyMs: 5, model: 'mock-model' }),
    fetchOpencodeGoUsage: async () => null,
    getCallLogs: () => [],
    clearCallLogs: () => {},
    dispose: () => {},
  };
  return { gateway, capturedRequests };
}

function createFakeCommitResult(seq: number): CommitFrameResult {
  return {
    written: true,
    kind: 'delta',
    seq,
    messageIndex: 0,
    serializedBytes: 128,
  };
}

function createFakeTableDomain(
  initialCatalog: TableCatalog,
  options?: { failOnSheetKey?: string },
): {
  domain: ITableDomain;
  getCurrentCatalog: () => TableCatalog;
  upsertedKeys: string[];
  droppedKeys: string[];
} {
  let catalog = deepCloneTableCatalog(initialCatalog);
  let seq = 1;
  const upsertedKeys: string[] = [];
  const droppedKeys: string[] = [];
  const listeners = new Set<(event: unknown) => void>();

  const domain: ITableDomain = {
    getSessionState: (): TableSessionState => ({
      chatId: 'chat_1',
      isolationKey: '',
      epoch: 1,
      ready: true,
      origin: 'udb_v3',
      catalog: deepCloneTableCatalog(catalog),
      lastFrameMessageIndex: 0,
      warnings: [],
    }),
    isSqlReadReady: () => true,
    loadChatSession: async () => domain.getSessionState(),
    getCatalog: () => deepCloneTableCatalog(catalog),
    queryReadOnly: () => ({ columns: [], values: [] }),
    executeRawSql: async () => ({
      ok: true,
      statementsExecuted: 0,
      totalChanges: 0,
      changedSheetKeys: [],
      lockedViolationsBlocked: 0,
    }),
    insertRow: async () => createFakeCommitResult(seq++),
    updateRow: async () => createFakeCommitResult(seq++),
    deleteRow: async () => createFakeCommitResult(seq++),
    upsertSheet: async (sheetKey: string, sheet: TableSheet) => {
      if (options?.failOnSheetKey === sheetKey && !upsertedKeys.includes(sheetKey)) {
        upsertedKeys.push(sheetKey);
        throw new Error(`Simulated upsert failure on ${sheetKey}`);
      }
      catalog[sheetKey] = deepCloneSheet(sheet);
      upsertedKeys.push(sheetKey);
      return createFakeCommitResult(seq++);
    },
    dropSheet: async (sheetKey: string) => {
      delete catalog[sheetKey];
      droppedKeys.push(sheetKey);
      return createFakeCommitResult(seq++);
    },
    applyAiFillResponse: async () => ({
      ok: true,
      statementsExecuted: 0,
      totalChanges: 0,
      changedSheetKeys: [],
      lockedViolationsBlocked: 0,
    }),
    onTableUpdated: (listener) => {
      listeners.add(listener as (event: unknown) => void);
      return () => {
        listeners.delete(listener as (event: unknown) => void);
      };
    },
    onFillStart: () => () => {},
    dispose: () => {
      listeners.clear();
    },
  };

  return {
    domain,
    getCurrentCatalog: () => catalog,
    upsertedKeys,
    droppedKeys,
  };
}

describe('TemplateAssistantService', () => {
  it('compiles valid add/rename/drop operations without mutating the source catalog', () => {
    const original = createBaseCatalog();
    const originalSnapshot = JSON.stringify(original);
    const service = new TemplateAssistantService();

    const result = service.compileProposal(original, [
      {
        kind: 'add_sheet',
        sheetKey: 'sheet_quests',
        sheetName: 'Quests',
        headers: ['row_id', 'Title', 'Status'],
      },
      {
        kind: 'add_column',
        sheetKey: 'sheet_characters',
        columnName: 'Mood',
      },
      {
        kind: 'rename_column',
        sheetKey: 'sheet_characters',
        columnName: 'Role',
        newColumnName: 'Faction',
      },
      {
        kind: 'drop_column',
        sheetKey: 'sheet_inventory',
        columnName: 'Count',
      },
      {
        kind: 'rename_sheet',
        sheetKey: 'sheet_inventory',
        sheetName: 'Bag',
      },
      {
        kind: 'update_ddl',
        sheetKey: 'sheet_quests',
        ddl: 'CREATE TABLE quests (\n  row_id INTEGER PRIMARY KEY,\n  title TEXT NOT NULL,\n  status TEXT DEFAULT \'open\'\n);',
      },
    ]);

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.previewCatalog).not.toBeNull();
    // Source catalog must remain untouched
    expect(JSON.stringify(original)).toBe(originalSnapshot);

    const chars = result.previewCatalog!.sheet_characters as TableSheet;
    expect(chars.content[0]).toEqual(['row_id', 'Name', 'Faction', 'Mood']);
    expect(chars.content[1]).toEqual(['1', 'Alice', 'Hero', '']);

    const bag = result.previewCatalog!.sheet_inventory as TableSheet;
    expect(bag.name).toBe('Bag');
    expect(bag.content[0]).toEqual(['row_id', 'Item']);
    expect(bag.content[1]).toEqual(['1', 'Potion']);

    const quests = result.previewCatalog!.sheet_quests as TableSheet;
    expect(quests.name).toBe('Quests');
    expect(quests.sourceData.ddl).toContain('CREATE TABLE quests');

    service.dispose();
  });

  it('rejects dropping or renaming row_id (column 0)', () => {
    const catalog = createBaseCatalog();
    const service = new TemplateAssistantService();

    const dropResult = service.compileProposal(catalog, [
      { kind: 'drop_column', sheetKey: 'sheet_characters', columnName: 'row_id' },
    ]);
    expect(dropResult.valid).toBe(false);
    expect(dropResult.previewCatalog).toBeNull();
    expect(dropResult.errors.some(e => e.toLowerCase().includes('row_id'))).toBe(true);

    const renameResult = service.compileProposal(catalog, [
      {
        kind: 'rename_column',
        sheetKey: 'sheet_characters',
        columnName: 'row_id',
        newColumnName: 'id',
      },
    ]);
    expect(renameResult.valid).toBe(false);
    expect(renameResult.previewCatalog).toBeNull();
    expect(renameResult.errors.some(e => e.toLowerCase().includes('row_id'))).toBe(true);
  });

  it('rejects duplicate canonical column names and invalid DDL', () => {
    const catalog = createBaseCatalog();
    const service = new TemplateAssistantService();

    const dupCol = service.compileProposal(catalog, [
      { kind: 'add_column', sheetKey: 'sheet_characters', columnName: '  name ' },
    ]);
    expect(dupCol.valid).toBe(false);
    expect(dupCol.errors.some(e => e.toLowerCase().includes('duplicate'))).toBe(true);

    const badDdl = service.compileProposal(catalog, [
      { kind: 'update_ddl', sheetKey: 'sheet_characters', ddl: 'NOT A VALID SQL STATEMENT' },
    ]);
    expect(badDdl.valid).toBe(false);
    expect(badDdl.errors.some(e => e.includes('CREATE TABLE'))).toBe(true);
  });

  it('catches PhysicalTableNameCollisionError cleanly into errors[]', () => {
    const catalog = createBaseCatalog();
    const service = new TemplateAssistantService();

    // Homophone distinct Chinese sheet names resolve to identical pinyin slug "shili".
    const result = service.compileProposal(catalog, [
      { kind: 'add_sheet', sheetKey: 'sheet_shili_a', sheetName: '势力', headers: ['row_id', '名称'] },
      { kind: 'add_sheet', sheetKey: 'sheet_shili_b', sheetName: '实力', headers: ['row_id', '名称'] },
    ]);

    expect(result.valid).toBe(false);
    expect(result.previewCatalog).toBeNull();
    expect(result.errors.some(e => e.includes('collision'))).toBe(true);
  });

  it('parses fenced JSON from AI, compiles proposal, and applies changes atomically', async () => {
    const catalog = createBaseCatalog();
    const aiPayload = [
      '```json',
      JSON.stringify([
        { kind: 'add_column', sheetKey: 'sheet_characters', columnName: 'HP' },
        { kind: 'drop_sheet', sheetKey: 'sheet_inventory' },
      ]),
      '```',
    ].join('\n');

    const ai = createFakeAiGateway(aiPayload);
    const td = createFakeTableDomain(catalog);
    const service = new TemplateAssistantService({
      aiGateway: ai.gateway,
      tableDomain: td.domain,
    });

    const compiled = await service.proposeChangesFromAi(catalog, 'Add HP to characters and drop inventory');
    expect(compiled.valid).toBe(true);
    expect(ai.capturedRequests).toHaveLength(1);
    expect(ai.capturedRequests[0]?.namespace).toBe('template-assistant');
    expect(ai.capturedRequests[0]?.role).toBe('templateAssistant');

    const applyResult = await service.applyCompiledProposal(compiled);
    expect(applyResult).toEqual({ ok: true });
    expect(td.droppedKeys).toEqual(['sheet_inventory']);
    expect(td.upsertedKeys).toEqual(['sheet_characters']);

    const updated = td.getCurrentCatalog();
    expect(updated.sheet_inventory).toBeUndefined();
    expect((updated.sheet_characters as TableSheet).content[0]).toEqual(['row_id', 'Name', 'Role', 'HP']);
  });

  it('rolls back dropped/upserted sheets when apply fails mid-batch', async () => {
    const catalog = createBaseCatalog();
    const td = createFakeTableDomain(catalog, { failOnSheetKey: 'sheet_characters' });
    const service = new TemplateAssistantService({ tableDomain: td.domain });

    const compiled = service.compileProposal(catalog, [
      { kind: 'add_column', sheetKey: 'sheet_characters', columnName: 'MP' },
      { kind: 'drop_sheet', sheetKey: 'sheet_inventory' },
    ]);
    expect(compiled.valid).toBe(true);

    const applyResult = await service.applyCompiledProposal(compiled);
    expect(applyResult.ok).toBe(false);
    expect(applyResult.error).toContain('Simulated upsert failure');

    // Dropped sheet must be restored during rollback
    const after = td.getCurrentCatalog();
    expect(after.sheet_inventory).toBeDefined();
    expect((after.sheet_characters as TableSheet).content[0]).toEqual(['row_id', 'Name', 'Role']);
  });

  it('returns clear parse errors for malformed AI JSON', () => {
    const badJson = parseTemplateOperationsFromAiResponse('{not valid');
    expect(badJson.error).toContain('Failed to parse');
    expect(badJson.operations).toEqual([]);

    const wrongKind = parseTemplateOperationsFromAiResponse(
      JSON.stringify([{ kind: 'truncate_all', sheetKey: 'sheet_a' }]),
    );
    expect(wrongKind.error).toContain('invalid kind');
  });

  it('forwards optional presetId, promptSegments, and anchorSheetKey in proposeChangesFromAi', async () => {
    const catalog = createBaseCatalog();
    const ai = createFakeAiGateway(
      JSON.stringify([{ kind: 'add_column', sheetKey: 'sheet_characters', columnName: 'Tag' }]),
    );
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });

    const compiled = await service.proposeChangesFromAi(
      catalog,
      'Add Tag',
      undefined,
      {
        presetId: 'preset_viz',
        promptSegments: [
          { role: 'SYSTEM', content: 'Custom visualizer system prompt' },
          { role: 'assistant', content: 'Ready.' },
        ],
        anchorSheetKey: 'sheet_characters',
      },
    );

    expect(compiled.valid).toBe(true);
    expect(ai.capturedRequests).toHaveLength(1);
    const req = ai.capturedRequests[0]!;
    expect(req.presetId).toBe('preset_viz');
    expect(req.messages[0]).toEqual({ role: 'system', content: 'Custom visualizer system prompt' });
    expect(req.messages[1]).toEqual({ role: 'assistant', content: 'Ready.' });
    expect(req.messages[2]?.content).toContain('Anchor sheet: sheet_characters');
  });
});
