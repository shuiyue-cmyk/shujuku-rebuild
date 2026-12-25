import { describe, expect, it } from 'vitest';
import { createEmptySheet, type TableCatalog, type TableSheet } from '../../../src/core/table-model';
import {
  ContinuationMaterialStore,
  formatReadOnlyCatalogSummary,
} from '../../../src/domain/continuation';

function makeCatalog(sheets: Record<string, TableSheet>): TableCatalog {
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'at_depth_as_system', depth: 2, order: 1000 },
        wrapperPlacement: { position: 'at_depth_as_system', depth: 2, order: 1001 },
      },
    },
    ...sheets,
  };
}

describe('ContinuationMaterialStore', () => {
  it('supports CRUD operations with defensive cloning', () => {
    const store = new ContinuationMaterialStore();

    const original = {
      id: 'mat-1',
      moduleKey: 'characters',
      title: 'Alice',
      content: 'Curious explorer',
      updatedAt: 100,
    };
    store.upsert(original);

    // Mutating original should not affect stored copy
    original.content = 'MUTATED';
    expect(store.get('mat-1')?.content).toBe('Curious explorer');

    store.upsert({
      id: 'mat-2',
      moduleKey: 'world',
      title: 'Citadel',
      content: 'Floating fortress',
      updatedAt: 50,
    });
    store.upsert({
      id: 'mat-3',
      moduleKey: 'characters',
      title: 'Bob',
      content: 'Veteran blacksmith',
      updatedAt: 150,
    });

    expect(store.list().map((m) => m.id)).toEqual(['mat-2', 'mat-1', 'mat-3']);
    expect(store.list('characters').map((m) => m.id)).toEqual(['mat-1', 'mat-3']);

    // Update existing entry
    store.upsert({
      id: 'mat-1',
      moduleKey: 'characters',
      title: 'Alice',
      content: 'Senior explorer',
      updatedAt: 200,
    });
    expect(store.get('mat-1')?.content).toBe('Senior explorer');
    expect(store.list('characters').map((m) => m.id)).toEqual(['mat-3', 'mat-1']);

    // Remove & clear
    expect(store.remove('mat-2')).toBe(true);
    expect(store.remove('missing')).toBe(false);
    expect(store.get('mat-2')).toBeNull();

    store.clear();
    expect(store.list()).toEqual([]);
  });

  it('rejects empty id or moduleKey on upsert', () => {
    const store = new ContinuationMaterialStore();

    expect(() =>
      store.upsert({ id: '   ', moduleKey: 'world', title: 'T', content: 'C', updatedAt: 1 }),
    ).toThrow(/id/i);

    expect(() =>
      store.upsert({ id: 'ok', moduleKey: '   ', title: 'T', content: 'C', updatedAt: 1 }),
    ).toThrow(/moduleKey/i);
  });

  it('computes module completion status accurately', () => {
    const store = new ContinuationMaterialStore();
    store.upsert({ id: 'c1', moduleKey: 'characters', title: 'Alice', content: 'Details', updatedAt: 1 });
    store.upsert({ id: 'c2', moduleKey: 'characters', title: 'Bob', content: 'More', updatedAt: 2 });
    store.upsert({ id: 'w1', moduleKey: 'world', title: 'Blank', content: '   \n  ', updatedAt: 3 });

    const statuses = store.getModuleCompletionStatus([
      'characters',
      'world',
      'plot',
      'characters', // duplicate should be ignored
    ]);

    expect(statuses).toEqual([
      { moduleKey: 'characters', count: 2, complete: true },
      { moduleKey: 'world', count: 1, complete: false },
      { moduleKey: 'plot', count: 0, complete: false },
    ]);
  });

  it('resolves material and extra placeholders without leaking prototype keys', () => {
    const store = new ContinuationMaterialStore();
    store.upsert({
      id: 'c1',
      moduleKey: 'characters',
      title: 'Alice',
      content: 'Ranger',
      updatedAt: 1,
    });
    store.upsert({
      id: 'c2',
      moduleKey: 'characters',
      title: '',
      content: 'Companion wolf',
      updatedAt: 2,
    });

    const template = [
      'Characters:\n{{material:characters}}',
      'Missing:{{ material:locations }}',
      'Goal: {{goal}}',
      'Keep: {{unknown}}',
      'Proto: {{toString}}',
    ].join('\n');

    const resolved = store.resolvePlaceholders(template, { goal: 'Cross the ridge' });

    expect(resolved).toBe([
      'Characters:\n### Alice\nRanger\n\nCompanion wolf',
      'Missing:',
      'Goal: Cross the ridge',
      'Keep: {{unknown}}',
      'Proto: {{toString}}',
    ].join('\n'));
  });

  it('formats read-only compact table catalog summary safely', () => {
    const store = new ContinuationMaterialStore();

    expect(store.formatReadOnlyCatalogSummary(null)).toBe('');
    expect(store.formatReadOnlyCatalogSummary(undefined)).toBe('');
    expect(formatReadOnlyCatalogSummary(makeCatalog({}))).toBe('');

    const characters = createEmptySheet({
      uid: 'sheet_chars',
      name: 'Characters',
      headers: ['row_id', 'Name', 'Role'],
      orderNo: 2,
    });
    characters.content.push(
      ['r1', 'Alice', 'A very long description that should be truncated cleanly'],
      ['r2', 'Bob', 'Blacksmith'],
      ['r3', 'Carol', 'Mage'],
    );

    const timeline = createEmptySheet({
      uid: 'sheet_timeline',
      name: 'Timeline',
      headers: ['row_id', 'Event'],
      orderNo: 1,
    });
    timeline.content.push(['e1', 'Dawn arrival']);

    const catalog = makeCatalog({
      sheet_chars: characters,
      sheet_timeline: timeline,
    });

    const snapshotBefore = JSON.stringify(catalog);
    const summary = store.formatReadOnlyCatalogSummary(catalog, {
      maxRowsPerSheet: 2,
      maxCellChars: 24,
    });

    expect(JSON.stringify(catalog)).toBe(snapshotBefore);
    expect(summary).toContain('[Read-Only Table Catalog]');
    // Sorted by orderNo: Timeline appears before Characters
    expect(summary.indexOf('Timeline (sheet_timeline')).toBeLessThan(
      summary.indexOf('Characters (sheet_chars'),
    );
    expect(summary).toContain('e1 | Dawn arrival');
    expect(summary).toContain('r1 | Alice | A very long descripti...');
    expect(summary).toContain('... (1 more rows)');

    // Respects maxTotalChars budget
    const capped = store.formatReadOnlyCatalogSummary(catalog, { maxTotalChars: 80 });
    expect(capped.length).toBeLessThanOrEqual(80);
  });
});
