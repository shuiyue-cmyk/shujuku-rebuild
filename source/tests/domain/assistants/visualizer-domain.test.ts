import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessageRecord, IHostGateway } from '@core/contracts';
import { createEmptySheet, getSortedSheets, type TableSheet } from '@core/table-model';
import { TableDomainService } from '@domain/table';
import { VisualizerDomainService } from '@domain/assistants';
import { SqliteEngine, UnifiedChatPersistence } from '@infra';

function createMockHost(initialChatId: string, initialChat: ChatMessageRecord[]): IHostGateway {
  return {
    isHostReady: () => true,
    getChat: () => initialChat,
    getChatLength: () => initialChat.length,
    getChatId: () => initialChatId,
    getCharacterId: () => 'char_1',
    getUserName: () => 'User',
    getPersonaDescription: () => '',
    getCurrentCharacter: () => null,
    getExtensionSettings: () => null,
    saveSettingsDebounced: () => {},
    saveChat: async () => true,
    beginCoalescedSaveWindow: () => async () => {},
    onPostChatSave: () => () => {},
    setChatMessages: async () => true,
    deleteLastMessage: async () => true,
    stopGeneration: () => {},
    getRequestHeaders: () => ({}),
    onHostEvent: () => () => {},
    emitHostEvent: () => {},
    isWorldbookAvailable: () => false,
    listWorldbooks: async () => [],
    resolveRawWorldbookName: async () => null,
    getCharacterWorldbookBinding: async () => ({ primary: null, additional: [] }),
    getWorldbookEntries: async () => [],
    setWorldbookEntries: async () => false,
    createWorldbookEntries: async () => false,
    deleteWorldbookEntries: async () => false,
    dispose: () => {},
  };
}

describe('VisualizerDomainService (with real TableDomainService + SqliteEngine)', () => {
  const disposables: Array<{ dispose: () => void | Promise<void> }> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()!.dispose();
    }
  });

  async function setupRealEnvironment() {
    const chat: ChatMessageRecord[] = [
      { is_user: true, mes: 'Start adventure' },
      { is_user: false, mes: 'Welcome hero!' },
    ];
    const host = createMockHost('viz_chat_1', chat);
    const persistence = new UnifiedChatPersistence();
    const engine = new SqliteEngine();
    const tableDomain = new TableDomainService({
      host,
      persistence,
      sqliteEngine: engine,
    });
    const visualizer = new VisualizerDomainService({ tableDomain });

    disposables.push(visualizer, tableDomain, engine);

    await tableDomain.loadChatSession('');

    const characters = createEmptySheet({
      uid: 'sheet_characters',
      name: 'Characters',
      headers: ['row_id', 'Name', 'Role'],
      orderNo: 0,
    });
    characters.content.push(['1', 'Alice', 'Scout']);
    characters.content.push(['2', 'Bob', 'Mage']);

    const items = createEmptySheet({
      uid: 'sheet_items',
      name: 'Items',
      headers: ['row_id', 'Item'],
      orderNo: 1,
    });
    items.content.push(['1', 'Lantern']);

    await tableDomain.upsertSheet('sheet_characters', characters);
    await tableDomain.upsertSheet('sheet_items', items);

    return { tableDomain, visualizer };
  }

  it('auto-bumps sourceRevision on external table updates and cleans up listener on dispose', async () => {
    const { tableDomain, visualizer } = await setupRealEnvironment();
    const revAfterSeed = visualizer.getSourceRevision();
    expect(revAfterSeed).toBeGreaterThanOrEqual(2);

    await tableDomain.insertRow('sheet_characters', ['3', 'Cara', 'Knight']);
    const revAfterExternal = visualizer.getSourceRevision();
    expect(revAfterExternal).toBe(revAfterSeed + 1);

    visualizer.dispose();
    await tableDomain.insertRow('sheet_characters', ['4', 'Dan', 'Bard']);
    expect(visualizer.getSourceRevision()).toBe(revAfterExternal);
  });

  it('supports cell, row, and column CRUD with row_id protection', async () => {
    const { visualizer } = await setupRealEnvironment();

    // Update regular cell
    const updCell = await visualizer.updateCell('sheet_characters', '1', 2, 'Ranger');
    expect(updCell.ok).toBe(true);
    expect(updCell.sheet?.content[1]).toEqual(['1', 'Alice', 'Ranger']);

    // Reject empty row_id overwrite
    const emptyId = await visualizer.updateCell('sheet_characters', '1', 0, '   ');
    expect(emptyId.ok).toBe(false);
    expect(emptyId.error).toContain('empty');

    // Reject duplicate row_id overwrite
    const dupId = await visualizer.updateCell('sheet_characters', '1', 0, '2');
    expect(dupId.ok).toBe(false);
    expect(dupId.error).toContain('Duplicate');

    // Add row with auto-allocated numeric row_id
    const addRowRes = await visualizer.addRow('sheet_characters', [null, 'Cara', 'Tank']);
    expect(addRowRes.ok).toBe(true);
    expect(addRowRes.sheet?.content[3]).toEqual(['3', 'Cara', 'Tank']);

    // Add column with default value and verify fallback DDL update
    const addColRes = await visualizer.addColumn('sheet_characters', 'Level', '1');
    expect(addColRes.ok).toBe(true);
    expect(addColRes.sheet?.content[0]).toEqual(['row_id', 'Name', 'Role', 'Level']);
    expect(addColRes.sheet?.content[1]).toEqual(['1', 'Alice', 'Ranger', '1']);
    expect(addColRes.sheet?.sourceData.ddl).toContain('CREATE TABLE');

    // Reject duplicate column name
    const dupColRes = await visualizer.addColumn('sheet_characters', '  level ');
    expect(dupColRes.ok).toBe(false);
    expect(dupColRes.error).toContain('Duplicate');

    // Reject renaming/dropping col 0 (row_id)
    const renRowId = await visualizer.renameColumn('sheet_characters', 0, 'id');
    expect(renRowId.ok).toBe(false);
    expect(renRowId.error).toContain('row_id');

    const dropRowId = await visualizer.dropColumn('sheet_characters', 0);
    expect(dropRowId.ok).toBe(false);
    expect(dropRowId.error).toContain('row_id');

    // Rename valid column
    const renCol = await visualizer.renameColumn('sheet_characters', 3, 'Rank');
    expect(renCol.ok).toBe(true);
    expect(renCol.sheet?.content[0]).toEqual(['row_id', 'Name', 'Role', 'Rank']);

    // Drop valid column
    const dropCol = await visualizer.dropColumn('sheet_characters', 2);
    expect(dropCol.ok).toBe(true);
    expect(dropCol.sheet?.content[0]).toEqual(['row_id', 'Name', 'Rank']);
    expect(dropCol.sheet?.content[1]).toEqual(['1', 'Alice', '1']);

    // Delete row
    const delRow = await visualizer.deleteRow('sheet_characters', '2');
    expect(delRow.ok).toBe(true);
    expect(delRow.sheet?.content.map(r => r[0])).toEqual(['row_id', '1', '3']);
  });

  it('reorders sheets and exports formatted JSON snapshots', async () => {
    const { tableDomain, visualizer } = await setupRealEnvironment();

    const reorderRes = await visualizer.reorderSheets(['sheet_items', 'sheet_characters']);
    expect(reorderRes.ok).toBe(true);

    const sorted = getSortedSheets(tableDomain.getCatalog()!);
    expect(sorted.map(entry => entry.sheetKey)).toEqual(['sheet_items', 'sheet_characters']);
    expect(sorted.map(entry => entry.sheet.orderNo)).toEqual([0, 1]);

    const json = visualizer.exportSheetJson('sheet_items');
    expect(json).not.toBeNull();
    const parsed = JSON.parse(json!) as { sheetKey: string; revision: number; sheet: TableSheet };
    expect(parsed.sheetKey).toBe('sheet_items');
    expect(parsed.revision).toBe(visualizer.getSourceRevision());
    expect(parsed.sheet.name).toBe('Items');
    expect(parsed.sheet.content[1]).toEqual(['1', 'Lantern']);

    expect(visualizer.exportSheetJson('sheet_missing')).toBeNull();
  });
});
