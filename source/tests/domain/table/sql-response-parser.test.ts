import { describe, expect, it } from 'vitest';
import {
  extractTableEditBlocks,
  sanitizeJsonPipeline,
  validateSqlTargetTables,
} from '@domain/table/sql-response-parser';

describe('sql-response-parser', () => {
  it('extracts SQL statements from <tableEdit>, strips HTML comments outside strings, and normalizes fullwidth syntax', () => {
    const response = `
剧情正文结束。
<tableEdit>
<!-- 更新角色境界 -->
INSERT INTO juesebiao （row_id， xingming， jingjie） VALUES （4， '林<!--保留-->风'， '元婴'）；
<!--
UPDATE juesebiao SET jingjie ＝ '化神' WHERE row_id ＝ 1；
-->
</tableEdit>
`;

    const extracted = extractTableEditBlocks(response);
    expect(extracted.rawBlocks).toHaveLength(1);
    expect(extracted.dslCommands).toHaveLength(0);
    expect(extracted.sqlStatements).toEqual([
      "INSERT INTO juesebiao (row_id, xingming, jingjie) VALUES (4, '林<!--保留-->风', '元婴')",
      "UPDATE juesebiao SET jingjie = '化神' WHERE row_id = 1",
    ]);
  });

  it('ignores bare ```sql fences and <!-- SQL --> markers by default (prose examples must never execute)', () => {
    const response = [
      '说明文本',
      '```sql',
      "INSERT INTO beibaobiao (row_id, wupin) VALUES (2, '飞剑');",
      '```',
      '<!-- SQL -->',
      "DELETE FROM renwubiao WHERE row_id = 9;",
    ].join('\n');

    const extracted = extractTableEditBlocks(response);
    expect(extracted.sqlStatements).toEqual([]);
    expect(extracted.rawBlocks).toEqual([]);
  });

  it('extracts standalone fences/markers only with explicit legacy opt-in, honoring lastPairOnly', () => {
    const response = [
      '说明文本',
      '```sql',
      "INSERT INTO beibaobiao (row_id, wupin) VALUES (2, '飞剑');",
      '```',
      '<!-- SQL -->',
      "DELETE FROM renwubiao WHERE row_id = 9;",
    ].join('\n');

    const extracted = extractTableEditBlocks(response, {
      allowStandaloneSqlFences: true,
      allowStandaloneSqlMarkers: true,
      lastPairOnly: false,
    });
    expect(extracted.sqlStatements).toEqual([
      "INSERT INTO beibaobiao (row_id, wupin) VALUES (2, '飞剑')",
      'DELETE FROM renwubiao WHERE row_id = 9',
    ]);

    const multiFence = [
      '```sql',
      "INSERT INTO t (a) VALUES (1);",
      '```',
      '```sql',
      "INSERT INTO t (a) VALUES (2);",
      '```',
    ].join('\n');
    const lastOnly = extractTableEditBlocks(multiFence, { allowStandaloneSqlFences: true });
    expect(lastOnly.sqlStatements).toEqual(['INSERT INTO t (a) VALUES (2)']);
  });

  it('does not execute fences after an unclosed <tableEdit> or prose SQL examples', () => {
    const unclosed = [
      '<tableEdit>',
      "INSERT INTO t (a) VALUES (1);",
      '```sql',
      "INSERT INTO t (a) VALUES (2);",
      '```',
    ].join('\n');
    const extracted = extractTableEditBlocks(unclosed, { allowStandaloneSqlFences: true });
    expect(extracted.rawBlocks).toEqual([]);
    expect(extracted.sqlStatements).toEqual([]);
  });

  it('parses legacy DSL insertRow / updateRow / deleteRow commands inside <tableEdit> HTML comments', () => {
    const response = `
<tableEdit>
<!--
insertRow(0, {"0": "萧炎", "1": "斗师",})
updateRow(0, 1, {'0': '美杜莎', '1': '斗宗'})
deleteRow(1, 0)
-->
</tableEdit>
`;

    const extracted = extractTableEditBlocks(response);
    expect(extracted.sqlStatements).toHaveLength(0);
    expect(extracted.dslCommands).toHaveLength(3);
    expect(extracted.dslCommands[0]).toMatchObject({
      kind: 'insertRow',
      sheetIndex: 0,
      rowData: { '0': '萧炎', '1': '斗师' },
    });
    expect(extracted.dslCommands[1]).toMatchObject({
      kind: 'updateRow',
      sheetIndex: 0,
      rowIndex: 1,
      rowData: { '0': '美杜莎', '1': '斗宗' },
    });
    expect(extracted.dslCommands[2]).toMatchObject({
      kind: 'deleteRow',
      sheetIndex: 1,
      rowIndex: 0,
    });
  });

  it('blocks SQL targeting internal _udb_*, _acu_*, sqlite_*, unauthorized sheets, or DDL statements', () => {
    const allowed = new Set(['juesebiao', 'jiyaobiao']);

    expect(
      validateSqlTargetTables(
        [
          "INSERT INTO juesebiao (row_id, xingming) VALUES (1, 'A')",
          'UPDATE "jiyaobiao" SET shijian = \'B\' WHERE row_id = 1',
        ],
        allowed,
      ),
    ).toEqual({ valid: true, unauthorizedTables: [] });

    const rejected = validateSqlTargetTables(
      [
        "UPDATE _udb_sheet_meta SET name = 'hacked'",
        'DELETE FROM sqlite_master WHERE 1 = 1',
        "INSERT INTO _acu_internal (id) VALUES (1)",
        "INSERT INTO other_sheet (row_id) VALUES (1)",
        'DROP TABLE juesebiao',
      ],
      allowed,
    );

    expect(rejected.valid).toBe(false);
    expect(rejected.unauthorizedTables).toEqual([
      '_acu_internal',
      '_udb_sheet_meta',
      '<forbidden:DROP>',
      'other_sheet',
      'sqlite_master',
    ]);
  });

  it('does not flag table names mentioned only inside SQL string literals', () => {
    const allowed = new Set(['jiyaobiao']);
    const result = validateSqlTargetTables(
      ["INSERT INTO jiyaobiao (row_id, shijian) VALUES (1, 'DELETE FROM _udb_sheet_meta')"],
      allowed,
    );
    expect(result).toEqual({ valid: true, unauthorizedTables: [] });
  });

  it('honors lastPairOnly on multiple <tableEdit> blocks and masks discarded blocks', () => {
    const multi = [
      '<tableEdit>```sql\nINSERT INTO t (a) VALUES (1);\n```</tableEdit>',
      'middle prose',
      '<tableEdit>INSERT INTO t (a) VALUES (2);</tableEdit>',
    ].join('\n');

    const lastOnly = extractTableEditBlocks(multi, { lastPairOnly: true });
    expect(lastOnly.rawBlocks).toHaveLength(1);
    expect(lastOnly.sqlStatements).toEqual(['INSERT INTO t (a) VALUES (2)']);

    const allBlocks = extractTableEditBlocks(multi, { lastPairOnly: false });
    expect(allBlocks.rawBlocks).toHaveLength(2);
    expect(allBlocks.sqlStatements).toEqual([
      'INSERT INTO t (a) VALUES (1)',
      'INSERT INTO t (a) VALUES (2)',
    ]);
  });

  it('repairs curly/fullwidth quote delimiters and trailing surplus parens in <tableEdit> SQL (W6-A #54)', () => {
    const curly = '<tableEdit>\nINSERT INTO t (a, b) VALUES (‘x;y’, 1);\n</tableEdit>';
    expect(extractTableEditBlocks(curly).sqlStatements).toEqual([
      "INSERT INTO t (a, b) VALUES ('x;y', 1)",
    ]);

    const doubleCurly = '<tableEdit>INSERT INTO t (a) VALUES (“v”);</tableEdit>';
    expect(extractTableEditBlocks(doubleCurly).sqlStatements).toEqual([
      "INSERT INTO t (a) VALUES ('v')",
    ]);

    const fullwidth = '<tableEdit>INSERT INTO t (a) VALUES (＇v＇);</tableEdit>';
    expect(extractTableEditBlocks(fullwidth).sqlStatements).toEqual([
      "INSERT INTO t (a) VALUES ('v')",
    ]);

    const extraParen = "<tableEdit>INSERT INTO t (a) VALUES ('x'));</tableEdit>";
    expect(extractTableEditBlocks(extraParen).sqlStatements).toEqual([
      "INSERT INTO t (a) VALUES ('x')",
    ]);
  });

  it('still never executes standalone fences with curly-quoted SQL outside <tableEdit> (gate intact)', () => {
    const response = '```sql\nINSERT INTO t (a) VALUES (‘x’);\n```';
    const extracted = extractTableEditBlocks(response);
    expect(extracted.sqlStatements).toEqual([]);
    expect(extracted.rawBlocks).toEqual([]);
  });

  it('normalizes code_index values in extracted INSERT/UPDATE statements (W6-A #54)', () => {
    const response = [
      '<tableEdit>',
      "INSERT INTO chronicle (code_index, summary) VALUES ('am0007', 's');",
      "UPDATE chronicle SET code_index = 'ａｍ０００８' WHERE row_id = 1;",
      '</tableEdit>',
    ].join('\n');
    expect(extractTableEditBlocks(response).sqlStatements).toEqual([
      "INSERT INTO chronicle (code_index, summary) VALUES ('AM0007', 's')",
      "UPDATE chronicle SET code_index = 'AM0008' WHERE row_id = 1",
    ]);
  });

  it('validates targets after quote repair without flagging string contents', () => {
    const allowed = new Set(['t']);
    expect(validateSqlTargetTables(['INSERT INTO t (a) VALUES (‘x’)'], allowed)).toEqual({
      valid: true,
      unauthorizedTables: [],
    });
    expect(validateSqlTargetTables(['INSERT INTO _udb_x (a) VALUES (‘1’)'], allowed).valid).toBe(false);
  });

  it('sanitizeJsonPipeline applies the legacy multi-stage layers', () => {
    const result = sanitizeJsonPipeline('{＂0＂: ＂a＂, -1: "b",}');
    expect(result.success).toBe(true);
    expect(JSON.parse(result.result)).toEqual({ '0': 'a', '-1': 'b' });
    expect(result.layersApplied).toContain('normalizeQuotes');
    expect(result.layersApplied).toContain('removeTrailingCommas');
    expect(result.layersApplied).toContain('fixNumericKeys');
  });

  it('recovers legacy DSL row objects through the JSON pipeline (fullwidth quotes, inner quotes, control chars, negative numeric keys)', () => {
    const response = [
      '<tableEdit>',
      'insertRow(0, {＂0＂: ＂萧炎＂, ＂1＂: ＂斗师＂})',
      'insertRow(0, {"0": "他说"你好"吗"})',
      'insertRow(0, {"0": "第一行\n第二行, 含逗号"})',
      'insertRow(0, {-1: "x", "0": "y"})',
      'insertRow(0, {「0」: 「美杜莎」})',
      '</tableEdit>',
    ].join('\n');

    const extracted = extractTableEditBlocks(response);
    expect(extracted.sqlStatements).toEqual([]);
    expect(extracted.dslCommands).toHaveLength(5);
    expect(extracted.dslCommands[0]).toMatchObject({ kind: 'insertRow', rowData: { '0': '萧炎', '1': '斗师' } });
    expect(extracted.dslCommands[1]).toMatchObject({ rowData: { '0': '他说"你好"吗' } });
    expect(extracted.dslCommands[2]).toMatchObject({ rowData: { '0': '第一行\n第二行, 含逗号' } });
    expect(extracted.dslCommands[3]).toMatchObject({ rowData: { '-1': 'x', '0': 'y' } });
    expect(extracted.dslCommands[4]).toMatchObject({ rowData: { '0': '美杜莎' } });
  });
});
