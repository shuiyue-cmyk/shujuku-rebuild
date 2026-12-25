import { describe, expect, it } from 'vitest';
import {
  PLOT_MARKER_END,
  PLOT_MARKER_START,
  extractTagsFromText,
  formatMergedPlotInjection,
  mergeExtractedTags,
  parseTagList,
  stripPlotInjectionMarkers,
  wrapPlotInjectionMarker,
} from '../../../src/domain/plot';

describe('plot-tag-utils', () => {
  describe('parseTagList', () => {
    it('splits by ASCII/Chinese commas, semicolons, and whitespace while preserving first-seen casing', () => {
      expect(parseTagList('Recall, plot，NOTES; recall  Plot  <Summary>')).toEqual([
        'Recall',
        'plot',
        'NOTES',
        'Summary',
      ]);
      expect(parseTagList('')).toEqual([]);
      expect(parseTagList(undefined)).toEqual([]);
    });
  });

  describe('extractTagsFromText', () => {
    it('extracts multiple tags case-insensitively and joins repeated occurrences cleanly', () => {
      const text = [
        'Preamble ignored.',
        '<Recall>',
        'AM0001 | 15m',
        '</recall>',
        '<RECALL mode="extra">AM0002 | 2d0h0m</RECALL>',
        '<plot>Hero enters the ruined hall.</plot>',
        '<empty>   </empty>',
      ].join('\n');

      const extracted = extractTagsFromText(text, ['recall', 'plot', 'empty', 'missing']);
      expect(extracted).toEqual({
        recall: 'AM0001 | 15m\n\nAM0002 | 2d0h0m',
        plot: 'Hero enters the ruined hall.',
      });
    });

    it('handles special regex characters in tag names safely', () => {
      const extracted = extractTagsFromText('<note.v1>Alpha</note.v1>', ['note.v1']);
      expect(extracted).toEqual({ 'note.v1': 'Alpha' });
    });
  });

  describe('mergeExtractedTags', () => {
    it('merges tags case-insensitively without duplicating identical blocks', () => {
      const merged = mergeExtractedTags(
        { Recall: 'Line A' },
        { recall: 'Line A\n\nLine B', plot: 'Scene 2' },
      );

      expect(merged).toEqual({
        Recall: 'Line A\n\nLine A\n\nLine B',
        plot: 'Scene 2',
      });

      const deduped = mergeExtractedTags({ Recall: 'Line A' }, { recall: 'Line A' });
      expect(deduped).toEqual({ Recall: 'Line A' });
    });
  });

  describe('formatMergedPlotInjection', () => {
    it('returns empty string when merged tags contain no non-empty content', () => {
      expect(formatMergedPlotInjection({})).toBe('');
      expect(formatMergedPlotInjection({ recall: '   ' }, '<x>{{recall}}</x>')).toBe('');
    });

    it('renders default XML tag blocks when no template is given', () => {
      const rendered = formatMergedPlotInjection({
        recall: 'AM0001 | 10m',
        plot: 'Advance to courtyard',
      });

      expect(rendered).toBe(
        '<recall>\nAM0001 | 10m\n</recall>\n\n<plot>\nAdvance to courtyard\n</plot>',
      );
    });

    it('renders injectTemplate placeholders case-insensitively', () => {
      const rendered = formatMergedPlotInjection(
        { Recall: 'Memory A', plot: 'Step B' },
        'Memories:\n{{ recall }}\n\nUnused:{{missing}}\n\nNext:\n{{PLOT}}',
      );

      expect(rendered).toBe('Memories:\nMemory A\n\nUnused:\n\nNext:\nStep B');
    });
  });

  describe('wrapPlotInjectionMarker & stripPlotInjectionMarkers', () => {
    it('wraps idempotently and strips canonical and legacy comment markers', () => {
      const wrapped = wrapPlotInjectionMarker('<plot>Next scene</plot>');
      expect(wrapped).toBe(`${PLOT_MARKER_START}\n<plot>Next scene</plot>\n${PLOT_MARKER_END}`);

      const doubleWrapped = wrapPlotInjectionMarker(wrapped);
      expect(doubleWrapped).toBe('');

      const mixed = [
        'User text before.',
        wrapped,
        '<!-- ACU_PLOT_START -->\nlegacy plot\n<!-- ACU_PLOT_END -->',
        '<!-- PLOT_START -->\nolder plot\n<!-- PLOT_END -->',
        '<!-- PLOT_INJECTION_START -->',
        'User text after.',
      ].join('\n');

      expect(stripPlotInjectionMarkers(mixed)).toBe('User text before.\n\nUser text after.');
      expect(wrapPlotInjectionMarker('   ')).toBe('');
    });
  });
});
