import { describe, expect, it } from 'vitest';
import {
  createEmptySheet,
  deepCloneTableCatalog,
  type TableCatalog,
  type TableSheet,
} from '@core/table-model';
import type {
  AiCompletionRequest,
  AiCompletionResult,
  IAiGateway,
  ITableDomain,
} from '@domain/contracts';
import {
  applyTemplateAssistantPlaceholders,
  buildAssistantPlaceholderContext,
  buildTemplateAssistantCumulativeCompileResult,
  buildTemplateAssistantMessages,
  buildUserPromptPayload,
  collectV3RowIdGuardFindings,
  compileTemplateAssistantDraft,
  computeCatalogFingerprint,
  getSupportKbArticle,
  getSupportOverviewTopic,
  hasV3RowIdSetReduction,
  listSupportKbTopics,
  parseTemplateAssistantDraft,
  searchSupportKbTopics,
  SUPPORT_JPL_SPEC_DIRECTIVE,
  TEMPLATE_ASSISTANT_EMBEDDED_REFERENCE_CHUNKS,
  TEMPLATE_ASSISTANT_EMBEDDED_REFERENCE_CHUNKS_ACU,
  TEMPLATE_ASSISTANT_PAYLOAD_PARTITION,
  buildTemplateAssistantEmbeddedReferenceText,
  TemplateAssistantService,
} from '@domain/assistants';

function baseCatalog(): TableCatalog {
  const chars = createEmptySheet({
    uid: 'sheet_characters', name: 'Characters', headers: ['row_id', 'Name', 'Role'], orderNo: 0,
    ddl: 'CREATE TABLE characters (\n  row_id INTEGER PRIMARY KEY,\n  name TEXT,\n  role TEXT\n);',
  });
  chars.content.push(['1', 'Alice', 'Hero']);
  chars.content.push(['2', 'Bob', 'Mage']);
  const inv = createEmptySheet({
    uid: 'sheet_inventory', name: 'Inventory', headers: ['row_id', 'Item', 'Count'], orderNo: 1,
    ddl: 'CREATE TABLE inventory (\n  row_id INTEGER PRIMARY KEY,\n  item TEXT,\n  count TEXT\n);',
  });
  inv.content.push(['1', 'Potion', '3']);
  const summary = createEmptySheet({
    uid: 'sheet_summary', name: '纪要表', headers: ['row_id', '事件'], orderNo: 2,
    ddl: 'CREATE TABLE chronicle (\n  row_id INTEGER PRIMARY KEY,\n  event TEXT\n);',
  });
  summary.content.push(['1', '开局']);
  return {
    mate: {
      type: 'chatSheets', version: 1, updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 },
      },
    },
    sheet_characters: chars,
    sheet_inventory: inv,
    sheet_summary: summary,
  };
}

function sheetOf(catalog: TableCatalog, key: string): TableSheet {
  return catalog[key] as TableSheet;
}

function v2Draft(catalog: TableCatalog, operations: readonly unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: 2,
    mode: 'modify_current_template_incremental',
    requestId: 'req-test-1',
    atomic: true,
    baseFingerprint: computeCatalogFingerprint(catalog),
    selectedSheetKey: 'sheet_characters',
    summary: 'test draft',
    warnings: [],
    operations,
    ...overrides,
  };
}

function fakeGateway(replies: readonly string[]): { gateway: IAiGateway; requests: AiCompletionRequest[] } {
  const requests: AiCompletionRequest[] = [];
  let cursor = 0;
  const gateway: IAiGateway = {
    complete: async (request: AiCompletionRequest): Promise<AiCompletionResult> => {
      requests.push({ ...request, messages: request.messages.map((m) => ({ ...m })) });
      const content = replies[cursor] ?? replies[replies.length - 1] ?? '';
      cursor += 1;
      return { content, model: 'mock', protocol: 'openai', durationMs: 1, logId: `l${cursor}` };
    },
    testConnection: async () => ({ ok: true, latencyMs: 1, model: 'mock' }),
    fetchOpencodeGoUsage: async () => null,
    getCallLogs: () => [],
    clearCallLogs: () => {},
    dispose: () => {},
  };
  return { gateway, requests };
}

function taggedDraft(draft: Record<string, unknown>): string {
  return `<templateAssistantDraft>${JSON.stringify(draft)}</templateAssistantDraft>`;
}

function v3FullSheet(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Characters',
    domain: 'chat',
    type: 'dynamic',
    enable: true,
    required: false,
    content: [
      ['row_id', 'Name', 'Role'],
      ['1', 'Alice', 'Hero'],
      ['2', 'Bob', 'Mage'],
    ],
    sourceData: {
      note: 'n', initNode: 'i', insertNode: 'in', updateNode: 'u', deleteNode: 'd',
      ddl: 'CREATE TABLE characters (\n  row_id INTEGER PRIMARY KEY,\n  name TEXT,\n  role TEXT\n);',
    },
    updateConfig: { uiSentinel: -1, contextDepth: 2, updateFrequency: 1, batchSize: 5, skipFloors: 0 },
    exportConfig: { enabled: true, entryName: 'Characters', keywords: 'hero', splitByRow: false },
    ...overrides,
  };
}

function v3Draft(catalog: TableCatalog, result: Record<string, unknown>): Record<string, unknown> {
  return {
    protocolVersion: 3,
    mode: 'single_sheet_full_replace',
    requestId: 'req-v3-1',
    atomic: true,
    baseFingerprint: computeCatalogFingerprint(catalog),
    selectedSheetKey: 'sheet_characters',
    summary: 'v3 draft',
    warnings: [],
    result,
  };
}

describe('W7-D V1/V2 incremental ops (compileTemplateAssistantDraft)', () => {
  it('patch_sheet_source_data applies node patches and rejects ddl', () => {
    const catalog = baseCatalog();
    const ok = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_source_data', sheetKey: 'sheet_characters',
        patch: { note: 'new note', updateNode: 'when mood changes' },
      }]),
    });
    expect(sheetOf(ok.candidateData, 'sheet_characters').sourceData.note).toBe('new note');
    expect(sheetOf(ok.candidateData, 'sheet_characters').sourceData.updateNode).toBe('when mood changes');
    expect(ok.diff.patchedSourceDataSheets[0]?.keys).toEqual(expect.arrayContaining(['note', 'updateNode']));
    // Input catalog untouched.
    expect(sheetOf(catalog, 'sheet_characters').sourceData.note).not.toBe('new note');

    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_source_data', sheetKey: 'sheet_characters',
        patch: { ddl: 'CREATE TABLE x (row_id INTEGER PRIMARY KEY);' },
      }]),
    })).toThrow(/ddl/);
  });

  it('patch_sheet_update_config sets typed + legacy extras and rejects unknown keys', () => {
    const catalog = baseCatalog();
    const result = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_update_config', sheetKey: 'sheet_characters',
        patch: { contextDepth: 4, groupId: 2, sendLatestRows: 3, sendRowsSqlTemplate: 'SELECT 1' },
      }]),
    });
    const sheet = sheetOf(result.candidateData, 'sheet_characters');
    expect(sheet.updateConfig.contextDepth).toBe(4);
    expect(sheet.updateConfig.uiSentinel).toBe(-1);
    expect((sheet.updateConfig as unknown as Record<string, unknown>)['groupId']).toBe(2);
    expect((sheet.updateConfig as unknown as Record<string, unknown>)['sendLatestRows']).toBe(3);
    expect(sheet.updateConfig.sendRowsSqlTemplate).toBe('SELECT 1');

    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_update_config', sheetKey: 'sheet_characters',
        patch: { notARealField: 1 },
      }]),
    })).toThrow(/未知字段/);
  });

  it('patch_sheet_export_config applies placements/keywords/extraIndex/splitByRow strictly', () => {
    const catalog = baseCatalog();
    const result = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_export_config', sheetKey: 'sheet_characters',
        patch: {
          keywords: 'alice,hero',
          splitByRow: true,
          extraIndexEnabled: true,
          extraIndexColumns: ['Name'],
          entryPlacement: { position: 'at_depth_as_system', depth: 5, order: 42 },
        },
      }]),
    });
    const exportConfig = sheetOf(result.candidateData, 'sheet_characters').exportConfig;
    expect(exportConfig.keywords).toBe('alice,hero');
    expect(exportConfig.splitByRow).toBe(true);
    expect(exportConfig.extraIndexEnabled).toBe(true);
    expect(exportConfig.extraIndexColumns).toEqual(['Name']);
    expect(exportConfig.entryPlacement.depth).toBe(5);
    expect(result.diff.patchedExportConfigSheets[0]?.keys).toContain('entryPlacement.depth');

    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_export_config', sheetKey: 'sheet_characters',
        patch: { bogusPlacement: { depth: 1 } },
      }]),
    })).toThrow(/未知字段/);
  });

  it('move_sheet reorders with exactly one anchor and renumbers orderNo', () => {
    const catalog = baseCatalog();
    const result = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{ op: 'move_sheet', sheetKey: 'sheet_characters', afterSheetKey: 'sheet_inventory' }]),
    });
    expect(result.orderedSheetKeys).toEqual(['sheet_inventory', 'sheet_characters', 'sheet_summary']);
    expect(sheetOf(result.candidateData, 'sheet_characters').orderNo).toBe(1);
    expect(result.diff.movedSheets).toHaveLength(1);

    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{ op: 'move_sheet', sheetKey: 'sheet_characters', beforeSheetKey: 'sheet_inventory', afterSheetKey: 'sheet_summary' }]),
    })).toThrow(/只能提供/);
    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{ op: 'move_sheet', sheetKey: 'sheet_characters' }]),
    })).toThrow(/只能提供/);
  });

  it('patch_sheet_content updates cells, deletes and adds rows with temp row_ids', () => {
    const catalog = baseCatalog();
    const result = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_content', sheetKey: 'sheet_characters',
        patch: {
          updateCells: [{ rowNumber: 1, columnName: 'Role', value: 'Leader' }],
          deleteRows: [2],
          addRows: [{ Name: 'Cara', Role: 'Healer' }],
        },
      }]),
    });
    const content = sheetOf(result.candidateData, 'sheet_characters').content;
    expect(content).toHaveLength(3);
    expect(content[1]).toEqual(['1', 'Alice', 'Leader']);
    expect(String(content[2]?.[1])).toBe('Cara');
    expect(String(content[2]?.[2])).toBe('Healer');
    expect(String(content[2]?.[0] ?? '').trim().length).toBeGreaterThan(0);
    expect(result.diff.patchedContentSheets[0]?.changes.join(' ')).toContain('改单元格');

    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_content', sheetKey: 'sheet_characters',
        patch: { addRows: [{ Nope: 'x' }] },
      }]),
    })).toThrow(/未知列/);
  });

  it('patch_sheet_schema rename/add/delete columns with DDL rules', () => {
    const catalog = baseCatalog();
    const withDdl = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_schema', sheetKey: 'sheet_characters',
        patch: {
          renameColumns: [{ from: 'Role', to: 'Faction' }],
          addColumns: [{ name: 'Mood', defaultValue: 'calm' }],
          ddl: 'CREATE TABLE characters (\n  row_id INTEGER PRIMARY KEY,\n  name TEXT,\n  faction TEXT,\n  mood TEXT\n);',
        },
      }]),
    });
    const sheet = sheetOf(withDdl.candidateData, 'sheet_characters');
    expect(sheet.content[0]).toEqual(['row_id', 'Name', 'Faction', 'Mood']);
    expect(sheet.content[1]?.[3]).toBe('calm');
    expect(sheet.sourceData.ddl).toContain('faction');

    // AI-21: add/delete column on a DDL sheet without providing ddl patches
    // the existing custom DDL in place instead of rejecting or regenerating.
    const patchedAdd = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_schema', sheetKey: 'sheet_characters',
        patch: { addColumns: [{ name: 'Extra' }] },
      }]),
    });
    const patchedSheet = sheetOf(patchedAdd.candidateData, 'sheet_characters');
    expect(patchedSheet.content[0]).toEqual(['row_id', 'Name', 'Role', 'Extra']);
    expect(patchedSheet.sourceData.ddl).toContain('role TEXT');
    expect(patchedSheet.sourceData.ddl).toContain('extra');

    // Deleting a column is high-risk.
    const deletion = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_schema', sheetKey: 'sheet_characters',
        patch: {
          deleteColumns: ['Role'],
          ddl: 'CREATE TABLE characters (\n  row_id INTEGER PRIMARY KEY,\n  name TEXT\n);',
        },
      }]),
    });
    expect(deletion.highRiskItems.some((item) => item.label.includes('删除列'))).toBe(true);
    expect(sheetOf(deletion.candidateData, 'sheet_characters').content[0]).toEqual(['row_id', 'Name']);
  });

  it('patch_sheet_locks normalizes row/column/cell changes and guards specialIndexLocked', () => {
    const catalog = baseCatalog();
    const result = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_locks', sheetKey: 'sheet_characters',
        patch: {
          rows: [{ rowNumber: 2, locked: true }],
          columns: [{ columnName: 'Role', locked: true }],
          cells: [{ rowNumber: 1, columnName: 'Name', locked: false }],
        },
      }]),
    });
    expect(result.lockChanges).toHaveLength(1);
    expect(result.lockChanges[0]?.rows).toEqual([{ rowIndex: 1, locked: true }]);
    expect(result.lockChanges[0]?.columns).toEqual([{ colIndex: 1, locked: true }]);
    expect(result.lockChanges[0]?.cells).toEqual([{ rowIndex: 0, colIndex: 0, locked: false }]);

    const special = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_locks', sheetKey: 'sheet_summary',
        patch: { specialIndexLocked: false },
      }]),
    });
    expect(special.lockChanges[0]?.specialIndexLocked).toBe(false);

    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_locks', sheetKey: 'sheet_characters',
        patch: { specialIndexLocked: true },
      }]),
    })).toThrow(/specialIndexLocked/);
  });

  it('patch_global_injection_config flips global diff + high-risk flag', () => {
    const catalog = baseCatalog();
    const result = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_global_injection_config',
        patch: { readableEntryPlacement: { position: 'at_depth_as_system', depth: 9, order: 10000 } },
      }]),
    });
    expect(result.candidateData.mate.globalInjectionConfig.readableEntryPlacement.depth).toBe(9);
    expect(result.diff.globalInjectionChanged).toBe(true);
    expect(result.highRiskItems.some((item) => item.type === 'patch_global_injection_config')).toBe(true);
  });

  it('add_sheet builds a complete sheet (generated DDL, example rows, anchor insert)', () => {
    const catalog = baseCatalog();
    const result = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'add_sheet',
        sheetName: '战利品表',
        headers: ['物品名称', '数量'],
        insertAfterSheetKey: 'sheet_characters',
        sourceData: { note: '记录战利品。' },
        updateConfig: { contextDepth: 3, groupId: 1 },
        exampleRows: [['铁剑', '1']],
      }]),
    });
    expect(result.diff.addedSheets).toHaveLength(1);
    const newKey = result.diff.addedSheets[0]!.sheetKey;
    expect(result.orderedSheetKeys[1]).toBe(newKey);
    const sheet = sheetOf(result.candidateData, newKey);
    expect(sheet.content[0]).toEqual(['row_id', '物品名称', '数量']);
    expect(sheet.sourceData.note).toBe('记录战利品。');
    expect(sheet.sourceData.ddl).toContain('CREATE TABLE');
    expect(sheet.content).toHaveLength(2);
    expect(String(sheet.content[1]?.[1])).toBe('铁剑');
    expect(String(sheet.content[1]?.[0] ?? '').trim().length).toBeGreaterThan(0);
    expect(sheet.updateConfig.contextDepth).toBe(3);
  });

  it('V1 drafts may only patch the selected sheet; V2 allows cross-sheet', () => {
    const catalog = baseCatalog();
    const v1 = { ...v2Draft(catalog, []), protocolVersion: 1, requestId: undefined, atomic: undefined };
    delete (v1 as Record<string, unknown>)['requestId'];
    delete (v1 as Record<string, unknown>)['atomic'];
    const v1Draft = {
      ...v1,
      operations: [{ op: 'patch_sheet_source_data', sheetKey: 'sheet_inventory', patch: { note: 'x' } }],
    };
    expect(() => compileTemplateAssistantDraft({
      catalog,
      currentSheetKey: 'sheet_characters',
      draft: v1Draft,
    })).toThrow(/selectedSheetKey/);

    const v2 = compileTemplateAssistantDraft({
      catalog,
      currentSheetKey: 'sheet_characters',
      draft: v2Draft(catalog, [{ op: 'patch_sheet_source_data', sheetKey: 'sheet_inventory', patch: { note: 'cross' } }]),
    });
    expect(sheetOf(v2.candidateData, 'sheet_inventory').sourceData.note).toBe('cross');
  });

  it('cumulative compile computes added/deleted/renamed/moved diffs', () => {
    const baseline = baseCatalog();
    const candidate = deepCloneTableCatalog(baseline);
    sheetOf(candidate, 'sheet_inventory').name = 'Bag';
    delete candidate['sheet_summary'];
    const quests = createEmptySheet({ uid: 'sheet_quests', name: 'Quests', headers: ['row_id', 'Title'], orderNo: 9 });
    candidate['sheet_quests'] = quests;
    const result = buildTemplateAssistantCumulativeCompileResult({
      baselineData: baseline,
      candidateData: candidate,
      candidateSheetOrder: ['sheet_quests', 'sheet_characters', 'sheet_inventory'],
    });
    expect(result.deletedSheetKeys).toEqual(['sheet_summary']);
    expect(result.diff.addedSheets.map((s) => s.sheetKey)).toEqual(['sheet_quests']);
    expect(result.diff.renamedSheets).toEqual([{ sheetKey: 'sheet_inventory', beforeName: 'Inventory', afterName: 'Bag' }]);
    expect(result.orderedSheetKeys).toEqual(['sheet_quests', 'sheet_characters', 'sheet_inventory']);
  });
});

describe('W7-D V3 single-sheet full replacement', () => {
  it('replace_sheet swaps the whole sheet, preserving uid/order and local aux keys', () => {
    const catalog = baseCatalog();
    const local = sheetOf(catalog, 'sheet_characters');
    local.sourceData.hiddenPhysicalColumns = ['secret_col'];
    (local.updateConfig as unknown as Record<string, unknown>)['groupId'] = 7;

    const result = compileTemplateAssistantDraft({
      catalog,
      draft: v3Draft(catalog, {
        action: 'replace',
        sheetKey: 'sheet_characters',
        sheet: v3FullSheet({
          name: 'People',
          content: [['row_id', 'Name', 'Role'], ['1', 'Alice', 'Leader'], ['2', 'Bob', 'Mage'], ['3', 'Cara', 'Healer']],
        }),
      }),
    });
    const sheet = sheetOf(result.candidateData, 'sheet_characters');
    expect(sheet.name).toBe('People');
    expect(sheet.uid).toBe('sheet_characters');
    expect(sheet.orderNo).toBe(0);
    expect(sheet.content).toHaveLength(4);
    expect(sheet.sourceData.hiddenPhysicalColumns).toEqual(['secret_col']);
    expect((sheet.updateConfig as unknown as Record<string, unknown>)['groupId']).toBe(7);
    expect((sheet as unknown as Record<string, unknown>)['domain']).toBe('chat');
    expect(result.diff.renamedSheets).toEqual([{ sheetKey: 'sheet_characters', beforeName: 'Characters', afterName: 'People' }]);
    expect(result.focusSheetKey).toBe('sheet_characters');
  });

  it('create allocates a key, delete removes with high-risk flag', () => {
    const catalog = baseCatalog();
    const created = compileTemplateAssistantDraft({
      catalog,
      draft: v3Draft(catalog, {
        action: 'create',
        insertAfterSheetKey: 'sheet_inventory',
        sheet: v3FullSheet({
          name: 'Quests',
          content: [['row_id', 'Title'], ['1', 'Find the sword']],
          sourceData: {
            note: 'n', initNode: 'i', insertNode: 'in', updateNode: 'u', deleteNode: 'd',
            ddl: 'CREATE TABLE quests (\n  row_id INTEGER PRIMARY KEY,\n  title TEXT\n);',
          },
          exportConfig: { enabled: true, entryName: 'Quests' },
        }),
      }),
    });
    expect(created.diff.addedSheets).toHaveLength(1);
    const newKey = created.diff.addedSheets[0]!.sheetKey;
    expect(created.orderedSheetKeys).toContain(newKey);
    expect(sheetOf(created.candidateData, newKey).name).toBe('Quests');

    const deleted = compileTemplateAssistantDraft({
      catalog,
      draft: v3Draft(catalog, { action: 'delete', sheetKey: 'sheet_inventory' }),
    });
    expect(deleted.deletedSheetKeys).toEqual(['sheet_inventory']);
    expect(deleted.candidateData['sheet_inventory']).toBeUndefined();
    expect(deleted.highRiskItems.some((item) => item.type === 'delete_sheet')).toBe(true);
  });

  it('V3 validation rejects missing ddl, duplicate row_ids, bad first header, missing fields', () => {
    const catalog = baseCatalog();
    const noDdl = v3FullSheet();
    (noDdl['sourceData'] as Record<string, unknown>)['ddl'] = '';
    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v3Draft(catalog, { action: 'replace', sheetKey: 'sheet_characters', sheet: noDdl }),
    })).toThrow(/ddl/);

    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v3Draft(catalog, {
        action: 'replace', sheetKey: 'sheet_characters',
        sheet: v3FullSheet({ content: [['row_id', 'Name', 'Role'], ['1', 'A', 'B'], ['1', 'C', 'D']] }),
      }),
    })).toThrow(/重复/);

    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v3Draft(catalog, {
        action: 'replace', sheetKey: 'sheet_characters',
        sheet: v3FullSheet({ content: [['id', 'Name', 'Role'], ['1', 'A', 'B']] }),
      }),
    })).toThrow(/row_id/);

    const missing = v3FullSheet();
    delete missing['enable'];
    expect(() => compileTemplateAssistantDraft({
      catalog,
      draft: v3Draft(catalog, { action: 'replace', sheetKey: 'sheet_characters', sheet: missing }),
    })).toThrow(/enable/);
  });

  it('row_id shrink guard reports silent row loss but not explicit deletes', () => {
    const catalog = baseCatalog();
    const candidate = deepCloneTableCatalog(catalog);
    sheetOf(candidate, 'sheet_characters').content = [
      ['row_id', 'Name', 'Role'],
      ['1', 'Alice', 'Hero'],
    ];
    const findings = collectV3RowIdGuardFindings(catalog, candidate, 'sheet_characters', '把 Role 改名为 Faction');
    expect(findings).toEqual([{ code: 'row_id_set_reduction', sheetKey: 'sheet_characters', missingRowIds: ['2'] }]);
    expect(hasV3RowIdSetReduction(findings)).toBe(true);
    expect(collectV3RowIdGuardFindings(catalog, candidate, 'sheet_characters', '删除第 2 行')).toEqual([]);
    expect(hasV3RowIdSetReduction([])).toBe(false);
  });
});

describe('W7-D reference docs & placeholder expansion', () => {
  it('built-in reference chunks are complete and aliased', () => {
    expect(TEMPLATE_ASSISTANT_EMBEDDED_REFERENCE_CHUNKS.length).toBeGreaterThanOrEqual(8);
    expect(TEMPLATE_ASSISTANT_EMBEDDED_REFERENCE_CHUNKS_ACU).toBe(TEMPLATE_ASSISTANT_EMBEDDED_REFERENCE_CHUNKS);
    const text = buildTemplateAssistantEmbeddedReferenceText();
    expect(text).toContain('原文嵌入');
    expect(text).toContain('ORM 查询');
    for (const chunk of TEMPLATE_ASSISTANT_EMBEDDED_REFERENCE_CHUNKS) {
      expect(text).toContain(chunk.section);
      expect(chunk.content.length).toBeGreaterThan(0);
    }
  });

  it('placeholder expansion is single-scan ($ values in replacements are not rescanned)', () => {
    const expanded = applyTemplateAssistantPlaceholders('req=$1 sheet=$2 docs={{assistant.referenceDocs}}', {
      '$1': 'contains $2 and $& literally',
      '$2': 'sheet_characters',
      '{{assistant.referenceDocs}}': 'DOC-TEXT',
    });
    expect(expanded).toBe('req=contains $2 and $& literally sheet=sheet_characters docs=DOC-TEXT');
    // Unknown tokens stay visible instead of being blanked.
    expect(applyTemplateAssistantPlaceholders('keep $3', { '$1': 'x' })).toBe('keep $3');
  });

  it('payload partition covers exactly the payload keys', () => {
    const catalog = baseCatalog();
    const payload = buildUserPromptPayload({
      catalog, currentSheetKey: 'sheet_characters', userRequest: 'rename Role', protocolVersion: 3,
    });
    const covered = Object.values(TEMPLATE_ASSISTANT_PAYLOAD_PARTITION).flat().sort();
    expect(covered).toEqual(Object.keys(payload).sort());
    const context = buildAssistantPlaceholderContext(payload, 'REFERENCE');
    expect(context['$1']).toBe('rename Role');
    expect(context['{{assistant.referenceDocs}}']).toBe('REFERENCE');
    expect(context['$4']).toContain('baseFingerprint');
  });

  it('buildTemplateAssistantMessages expands segments, appends docs/core, inserts history', () => {
    const catalog = baseCatalog();
    const messages = buildTemplateAssistantMessages({
      catalog,
      currentSheetKey: 'sheet_characters',
      userRequest: '把 Role 改名为 Faction',
      protocolVersion: 2,
      promptSegments: [
        { role: 'SYSTEM', content: 'req=$1 cur=$2 all=$3 proto=$4 docs={{assistant.referenceDocs}}' },
      ],
      priorTurns: [{ user: 'earlier ask', assistant: 'earlier answer' }],
    });
    const joined = messages.map((m) => m.content).join('\n---MSG---\n');
    expect(messages[0]?.role).toBe('SYSTEM');
    expect(joined).toContain('把 Role 改名为 Faction');
    expect(joined).toContain('sheet_characters');
    expect(joined).toContain('ORM 查询');
    expect(joined).toContain('[ACU 改表助手核心协议]');
    expect(joined).not.toContain('{{assistant.referenceDocs}}');
    // Multi-turn history appears after the segments, followed by the current request.
    const historyIndex = messages.findIndex((m) => m.content === 'earlier ask');
    expect(historyIndex).toBeGreaterThan(0);
    expect(messages[historyIndex + 1]).toEqual({ role: 'assistant', content: 'earlier answer' });
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: '把 Role 改名为 Faction' });
  });

  it('parseTemplateAssistantDraft accepts tagged, fenced and bare JSON', () => {
    const catalog = baseCatalog();
    const draft = v2Draft(catalog, [{ op: 'rename_sheet', sheetKey: 'sheet_inventory', newName: 'Bag' }]);
    expect(parseTemplateAssistantDraft(taggedDraft(draft)).protocolVersion).toBe(2);
    expect(parseTemplateAssistantDraft('```json\n' + JSON.stringify(draft) + '\n```').protocolVersion).toBe(2);
    expect(parseTemplateAssistantDraft(JSON.stringify(draft)).protocolVersion).toBe(2);
    expect(() => parseTemplateAssistantDraft('no json here')).toThrow();
  });
});

describe('W7-D AI generation paths (multi-turn, fingerprint, guard)', () => {
  it('proposeDraftFromAi (V2) sends history, compiles, and maps operations', async () => {
    const catalog = baseCatalog();
    const draft = v2Draft(catalog, [{
      op: 'patch_sheet_source_data', sheetKey: 'sheet_characters', patch: { note: 'from ai' },
    }]);
    const ai = fakeGateway([taggedDraft(draft)]);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const result = await service.proposeDraftFromAi(catalog, '更新说明', undefined, {
      protocolVersion: 2,
      priorTurns: [{ user: 'first ask', assistant: 'first answer' }],
    });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.draft?.protocolVersion).toBe(2);
    expect(sheetOf(result.previewCatalog!, 'sheet_characters').sourceData.note).toBe('from ai');
    expect(result.operations.length).toBeGreaterThan(0);
    const sentContents = ai.requests[0]!.messages.map((m) => m.content);
    expect(sentContents.some((c) => c.includes('first ask'))).toBe(true);
    expect(sentContents.some((c) => c.includes('earlier') || c.includes('first answer'))).toBe(true);
    service.dispose();
  });

  it('proposeChangesFromAi with protocolVersion=3 maps back to the Wave-2 proposal shape', async () => {
    const catalog = baseCatalog();
    const draft = v3Draft(catalog, {
      action: 'replace', sheetKey: 'sheet_characters',
      sheet: v3FullSheet({ content: [['row_id', 'Name', 'Role'], ['1', 'Alice', 'Leader']] }),
    });
    const ai = fakeGateway([taggedDraft(draft)]);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const proposal = await service.proposeChangesFromAi(catalog, '改一下角色表（删掉第二行）', undefined, {
      protocolVersion: 3,
      anchorSheetKey: 'sheet_characters',
    });
    expect(proposal.valid).toBe(true);
    expect(proposal.baseCatalogFingerprint).toBe(computeCatalogFingerprint(catalog));
    expect(proposal.draft?.protocolVersion).toBe(3);
    expect(proposal.previewCatalog).not.toBeNull();
    expect(sheetOf(proposal.previewCatalog!, 'sheet_characters').content).toHaveLength(2);
    // User explicitly asked to delete row 2, so the shrink guard stays silent.
    expect(proposal.v3RowIdGuardFindings).toEqual([]);
    service.dispose();
  });

  it('V3 shrink without delete intent surfaces guard findings + warning', async () => {
    const catalog = baseCatalog();
    const draft = v3Draft(catalog, {
      action: 'replace', sheetKey: 'sheet_characters',
      sheet: v3FullSheet({ content: [['row_id', 'Name', 'Role'], ['1', 'Alice', 'Leader']] }),
    });
    const ai = fakeGateway([taggedDraft(draft)]);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const result = await service.proposeDraftFromAi(catalog, '把 Role 列改名为 Faction', undefined, { protocolVersion: 3 });
    expect(result.valid).toBe(true);
    expect(result.v3RowIdGuardFindings).toEqual([
      { code: 'row_id_set_reduction', sheetKey: 'sheet_characters', missingRowIds: ['2'] },
    ]);
    expect(result.warnings.join(' ')).toContain('row_id');
    service.dispose();
  });

  it('fingerprint mismatch is rejected without a preview catalog', async () => {
    const catalog = baseCatalog();
    const draft = v2Draft(catalog, []);
    draft['baseFingerprint'] = 'fnv1a:deadbeef:0';
    const ai = fakeGateway([taggedDraft(draft)]);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const result = await service.proposeDraftFromAi(catalog, 'anything', undefined, { protocolVersion: 2 });
    expect(result.valid).toBe(false);
    expect(result.compileResult).toBeNull();
    expect(result.previewCatalog).toBeNull();
    expect(result.errors.join(' ')).toContain('baseFingerprint');
    service.dispose();
  });

  it('applyCompiledDraft rejects stale previews after schema drift (Wave-2 guard)', async () => {
    const catalog = baseCatalog();
    let current = deepCloneTableCatalog(catalog);
    const upserted: string[] = [];
    const tableDomain = {
      getCatalog: () => deepCloneTableCatalog(current),
      upsertSheet: async (sheetKey: string, sheet: TableSheet) => {
        upserted.push(sheetKey);
        current[sheetKey] = deepCloneTableCatalog({ mate: current.mate, [sheetKey]: sheet })[sheetKey] as TableSheet;
        return { written: true, kind: 'delta', seq: 1, messageIndex: 0, serializedBytes: 1 };
      },
      dropSheet: async (sheetKey: string) => {
        delete current[sheetKey];
        return { written: true, kind: 'delta', seq: 1, messageIndex: 0, serializedBytes: 1 };
      },
      onTableUpdated: () => () => {},
    } as unknown as ITableDomain;

    const service = new TemplateAssistantService({ tableDomain });
    const compiled = service.compileDraft(catalog, v2Draft(catalog, [{
      op: 'patch_sheet_source_data', sheetKey: 'sheet_characters', patch: { note: 'ai note' },
    }]));

    const drifted = deepCloneTableCatalog(current);
    sheetOf(drifted, 'sheet_characters').name = 'Renamed Elsewhere';
    current = drifted;

    const stale = await service.applyCompiledDraft(compiled, {
      expectedCatalogFingerprint: computeCatalogFingerprint(catalog),
    });
    expect(stale.ok).toBe(false);
    expect(stale.error).toContain('changed');
    expect(upserted).toEqual([]);

    const fresh = service.compileDraft(current, v2Draft(current, [{
      op: 'patch_sheet_source_data', sheetKey: 'sheet_characters', patch: { note: 'ai note' },
    }]));
    const applied = await service.applyCompiledDraft(fresh, {
      expectedCatalogFingerprint: computeCatalogFingerprint(current),
    });
    expect(applied.ok).toBe(true);
    expect(upserted).toContain('sheet_characters');
    service.dispose();
  });
});

describe('W7-D support KB overview & token-savings topics (#70)', () => {
  it('overview topic exists with TauriTavern/mode/dashboard essentials', () => {
    const overview = getSupportKbArticle('overview');
    expect(overview).not.toBeNull();
    expect(overview?.category).toBe('core');
    expect(overview?.content).toContain('TauriTavern');
    expect(overview?.content).toContain('高手模式');
    expect(overview?.content).toContain('仪表盘');
    expect(overview?.content).toContain('WebKitGTK');
    expect(getSupportOverviewTopic()?.id).toBe('overview');
    expect(listSupportKbTopics().some((t) => t.id === 'overview')).toBe(true);
    expect(searchSupportKbTopics('overview', 3)[0]?.id).toBe('overview');
    // Compact index must not leak article bodies.
    const meta = listSupportKbTopics().find((t) => t.id === 'overview');
    expect(meta).toBeDefined();
    expect('content' in (meta as unknown as Record<string, unknown>)).toBe(false);
  });

  it('token-savings topic covers lossy compression, audit, auto-compress and script protection', () => {
    const article = getSupportKbArticle('TOKEN-SAVINGS');
    expect(article).not.toBeNull();
    expect(article?.content).toContain('有损压缩');
    expect(article?.content).toContain('核验');
    expect(article?.content).toContain('自动压缩纪要表');
    expect(article?.content).toContain('脚本保护');
    expect(article?.content).toContain('确认替换压缩');
    expect(searchSupportKbTopics('token-savings', 3)[0]?.id).toBe('token-savings');
  });

  it('JPL directive remains exported for the support system prompt', () => {
    expect(SUPPORT_JPL_SPEC_DIRECTIVE).toBe('回复遵循 JPL Publication 95-9(NASA-CR-198884)');
  });
});
