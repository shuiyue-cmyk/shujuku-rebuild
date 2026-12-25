import { describe, expect, it } from 'vitest';
import {
  createEmptySheet,
  deepCloneSheet,
  deepCloneTableCatalog,
  getSortedSheets,
  isSheetKey,
  type TableCatalog,
  type TableSheet,
} from '../../src/core/table-model';

function sampleCatalog(): TableCatalog {
  const chars = createEmptySheet({
    uid: 'sheet_characters',
    name: 'Characters',
    headers: [null, 'Name', 'HP'],
    orderNo: 2,
    ddl: 'CREATE TABLE characters (row_id INTEGER PRIMARY KEY, name TEXT, hp INTEGER);',
  });
  chars.content.push([1, 'Alice', 100]);
  chars.seedRows = [['1', 'SeedAlice', 50]];
  chars.sourceData.hiddenPhysicalColumns = ['secret'];
  chars.sourceData.tableAliases = ['Chars'];
  chars.sourceData.columnAliases = { name: ['Full Name'] };
  chars.exportConfig.extraIndexColumns = ['Name'];
  chars.exportConfig.extraIndexColumnModes = { Name: 'exact' };
  chars.exportConfig.injectIntoWorldbook = true;
  chars.exportConfig.sqlInjectionTemplate = 'SELECT * FROM characters;';
  chars.updateConfig.sendRowsSqlTemplate = 'SELECT * FROM characters LIMIT 5;';

  const items = createEmptySheet({
    uid: 'sheet_items',
    name: 'Items',
    headers: ['row_id', 'Title'],
    orderNo: 1,
  });

  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 100 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 99 },
      },
    },
    sheet_characters: chars,
    sheet_items: items,
  };
}

describe('table-model', () => {
  it('detects sheet keys and sorts sheets by orderNo then key', () => {
    expect(isSheetKey('sheet_abc')).toBe(true);
    expect(isSheetKey('mate')).toBe(false);

    const catalog = sampleCatalog();
    const sorted = getSortedSheets(catalog);
    expect(sorted.map(entry => entry.sheetKey)).toEqual(['sheet_items', 'sheet_characters']);

    (catalog['sheet_items'] as TableSheet).orderNo = 2;
    const tied = getSortedSheets(catalog);
    expect(tied.map(entry => entry.sheetKey)).toEqual(['sheet_characters', 'sheet_items']);
  });

  it('deep clones sheets and catalogs without sharing mutable references', () => {
    const original = sampleCatalog();
    const clone = deepCloneTableCatalog(original);

    const origChars = original['sheet_characters'] as TableSheet;
    const cloneChars = clone['sheet_characters'] as TableSheet;

    clone.mate.globalInjectionConfig.readableEntryPlacement.depth = 99;
    cloneChars.content[0]![1] = 'Mutated';
    cloneChars.content[1]![2] = 0;
    cloneChars.seedRows![0]![1] = 'MutatedSeed';
    cloneChars.sourceData.hiddenPhysicalColumns!.push('x');
    cloneChars.sourceData.tableAliases!.push('Alias2');
    cloneChars.sourceData.columnAliases!['name']!.push('AliasCol');
    cloneChars.exportConfig.extraIndexColumns.push('HP');
    cloneChars.exportConfig.extraIndexColumnModes['HP'] = 'range';
    cloneChars.exportConfig.entryPlacement.order = 5;

    expect(original.mate.globalInjectionConfig.readableEntryPlacement.depth).toBe(2);
    expect(origChars.content[0]![1]).toBe('Name');
    expect(origChars.content[1]![2]).toBe(100);
    expect(origChars.seedRows![0]![1]).toBe('SeedAlice');
    expect(origChars.sourceData.hiddenPhysicalColumns).toEqual(['secret']);
    expect(origChars.sourceData.tableAliases).toEqual(['Chars']);
    expect(origChars.sourceData.columnAliases!['name']).toEqual(['Full Name']);
    expect(origChars.exportConfig.extraIndexColumns).toEqual(['Name']);
    expect(origChars.exportConfig.extraIndexColumnModes).toEqual({ Name: 'exact' });
    expect(origChars.exportConfig.entryPlacement.order).toBe(10000);

    const singleClone = deepCloneSheet(origChars);
    expect(singleClone.exportConfig.sqlInjectionTemplate).toBe('SELECT * FROM characters;');
    expect(singleClone.exportConfig.injectIntoWorldbook).toBe(true);
    expect(singleClone.updateConfig.sendRowsSqlTemplate).toBe('SELECT * FROM characters LIMIT 5;');
  });
});
