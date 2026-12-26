// @vitest-environment jsdom
/**
 * W11-B remediation tests (AI-18..AI-24, AI-28):
 * default v3 protocol + multi-turn priorTurns, transport retry + repair loop,
 * custom-DDL preservation, protocol consistency + preflight, legacy v2 prompt
 * migration + active-protocol placeholder expansion, high-risk items and
 * orderNo-sorted sheet keys in the visualizer assistant.
 *
 * Imports use direct module paths (not the assistants barrel) so this suite
 * stays runnable independent of unrelated barrel siblings.
 */
import { describe, expect, it } from 'vitest';
import { createEmptySheet, type TableCatalog, type TableSheet } from '@core/table-model';
import type { AiCompletionRequest, AiCompletionResult, IAiGateway } from '@domain/contracts';
import type { TemplateProposalCompileResult } from '@domain/m5-contracts';
import {
  buildCoreProtocolCard,
  buildDefaultTemplateAssistantSystemPrompt,
  buildPseudoRoleTemplateAssistantPromptSegments,
  buildTemplateAssistantMessages,
  buildUserPromptPayload,
  computeCatalogFingerprint,
  isLegacyV2ProtocolSegment,
  migrateLegacyV2ProtocolSegments,
  TemplateAssistantService,
} from '@domain/assistants/template-assistant';
import { compileTemplateAssistantDraft } from '@domain/assistants/template-assistant-compiler';
import {
  buildDefaultPromptSegments,
  buildVisualizerAssistantDiffGroups,
  buildVisualizerAssistantHighRiskItems,
  buildVisualizerAssistantPriorTurns,
  mapProposalToSessionResult,
  type TemplateAssistantSessionResult_ACU,
  type VisualizerAssistantTurn,
} from '../../../src/presentation-v2/composables/visualizer/useVisualizerAssistant';

const CUSTOM_DDL = [
  'CREATE TABLE characters (',
  '  row_id INTEGER PRIMARY KEY, -- 行号',
  '  name TEXT NOT NULL UNIQUE, -- 姓名',
  "  role TEXT DEFAULT 'hero', -- 角色",
  '  CONSTRAINT uq_characters_name UNIQUE (name)',
  ');',
].join('\n');

function baseCatalog(): TableCatalog {
  const chars = createEmptySheet({
    uid: 'sheet_characters', name: 'Characters', headers: ['row_id', 'Name', 'Role'], orderNo: 0,
    ddl: CUSTOM_DDL,
  });
  chars.content.push(['1', 'Alice', 'Hero']);
  chars.content.push(['2', 'Bob', 'Mage']);
  const inv = createEmptySheet({
    uid: 'sheet_inventory', name: 'Inventory', headers: ['row_id', 'Item', 'Count'], orderNo: 1,
    ddl: 'CREATE TABLE inventory (\n  row_id INTEGER PRIMARY KEY,\n  item TEXT,\n  count TEXT\n);',
  });
  inv.content.push(['1', 'Potion', '3']);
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
  };
}

function sheetOf(catalog: TableCatalog, key: string): TableSheet {
  return catalog[key] as TableSheet;
}

function tagged(draft: Record<string, unknown>): string {
  return `<templateAssistantDraft>${JSON.stringify(draft)}</templateAssistantDraft>`;
}

function v3Draft(catalog: TableCatalog, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: 3,
    mode: 'single_sheet_full_replace',
    requestId: 'req-w11b',
    atomic: true,
    baseFingerprint: computeCatalogFingerprint(catalog),
    selectedSheetKey: 'sheet_characters',
    summary: 'v3 draft',
    warnings: [],
    result: {
      action: 'replace',
      sheetKey: 'sheet_characters',
      sheet: {
        name: 'Characters',
        domain: 'chat',
        type: 'dynamic',
        enable: true,
        required: false,
        content: [
          ['row_id', 'Name', 'Role'],
          ['1', 'Alice', 'Leader'],
          ['2', 'Bob', 'Mage'],
        ],
        sourceData: {
          note: 'n', initNode: 'i', insertNode: 'in', updateNode: 'u', deleteNode: 'd',
          ddl: CUSTOM_DDL,
        },
        updateConfig: { uiSentinel: -1, contextDepth: 2, updateFrequency: 1, batchSize: 5, skipFloors: 0 },
        exportConfig: { enabled: true, entryName: 'Characters', keywords: 'hero', splitByRow: false },
      },
    },
    ...overrides,
  };
}

function v2Draft(catalog: TableCatalog, operations: readonly unknown[]): Record<string, unknown> {
  return {
    protocolVersion: 2,
    mode: 'modify_current_template_incremental',
    requestId: 'req-w11b-v2',
    atomic: true,
    baseFingerprint: computeCatalogFingerprint(catalog),
    selectedSheetKey: 'sheet_characters',
    summary: 'v2 draft',
    warnings: [],
    operations,
  };
}

type GatewayStep = string | Error;

function fakeGateway(steps: readonly GatewayStep[]): { gateway: IAiGateway; requests: AiCompletionRequest[] } {
  const requests: AiCompletionRequest[] = [];
  let cursor = 0;
  const gateway: IAiGateway = {
    complete: async (request: AiCompletionRequest): Promise<AiCompletionResult> => {
      requests.push({ ...request, messages: request.messages.map((m) => ({ ...m })) });
      const step = steps[cursor] ?? steps[steps.length - 1] ?? '';
      cursor += 1;
      if (step instanceof Error) throw step;
      return { content: step, model: 'mock', protocol: 'openai', durationMs: 1, logId: `l${cursor}` };
    },
    testConnection: async () => ({ ok: true, latencyMs: 1, model: 'mock' }),
    fetchOpencodeGoUsage: async () => null,
    getCallLogs: () => [],
    clearCallLogs: () => {},
    dispose: () => {},
  };
  return { gateway, requests };
}

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

describe('W11-B AI-20 default v3 protocol', () => {
  it('payload, core card and default prompt default to v3 with DDL/content included', () => {
    const catalog = baseCatalog();
    const payload = buildUserPromptPayload({ catalog, currentSheetKey: 'sheet_characters', userRequest: '改表' });
    const constraints = payload['constraints'] as Record<string, unknown>;
    expect(constraints['protocolVersion']).toBe(3);
    const selected = payload['selectedSheet'] as Record<string, unknown>;
    expect((selected['sourceData'] as Record<string, unknown>)['ddl']).toContain('CREATE TABLE characters');
    expect(selected['content']).toBeDefined();

    expect(buildCoreProtocolCard()).toContain('protocolVersion=3');
    expect(buildCoreProtocolCard()).toContain('[ACU 改表助手核心协议]');
    const systemPrompt = buildDefaultTemplateAssistantSystemPrompt();
    expect(systemPrompt).toContain('protocolVersion=3');
    expect(systemPrompt).toContain('single_sheet_full_replace');
    expect(systemPrompt).toContain('语法文档');
  });

  it('pseudo-role default segments are the rich Chinese 10-card v3 template', () => {
    const segments = buildPseudoRoleTemplateAssistantPromptSegments();
    expect(segments).toHaveLength(10);
    expect(segments[0]?.content).toContain('protocolVersion=3');
    expect(segments.some((seg) => seg.content.includes('$1'))).toBe(true);
    expect(segments.some((seg) => seg.content.includes('{{assistant.referenceDocs}}'))).toBe(true);
    // Prefill card must not contain the literal opening tag (baseline constraint).
    expect(segments[segments.length - 1]?.content).not.toContain('<templateAssistantDraft>');
    const v2 = buildPseudoRoleTemplateAssistantPromptSegments(2);
    expect(v2[0]?.content).toContain('protocolVersion=2');
  });

  it('proposeDraftFromAi defaults to v3 when no protocol is requested', async () => {
    const catalog = baseCatalog();
    const ai = fakeGateway([tagged(v3Draft(catalog))]);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const result = await service.proposeDraftFromAi(catalog, '把 Role 改为 Leader', undefined, {
      retryBaseDelayMs: 0,
    });
    expect(result.valid).toBe(true);
    expect(result.draft?.protocolVersion).toBe(3);
    service.dispose();
  });
});

describe('W11-B AI-22 protocol consistency + preflight', () => {
  it('v3 request rejects v2 output; explicit v2 request accepts v1 but rejects v3', async () => {
    const catalog = baseCatalog();

    const v3Req = fakeGateway([tagged(v2Draft(catalog, []))]);
    const s1 = new TemplateAssistantService({ aiGateway: v3Req.gateway });
    const rejected = await s1.proposeDraftFromAi(catalog, 'x', undefined, {
      protocolVersion: 3, retryBaseDelayMs: 0, maxRepairRetries: 0,
    });
    expect(rejected.valid).toBe(false);
    expect(rejected.errors.join(' ')).toContain('协议版本');
    s1.dispose();

    const v1Draft = {
      protocolVersion: 1,
      mode: 'modify_current_template_incremental',
      baseFingerprint: computeCatalogFingerprint(catalog),
      selectedSheetKey: 'sheet_characters',
      summary: 'v1',
      warnings: [],
      operations: [{ op: 'rename_sheet', sheetKey: 'sheet_inventory', newName: 'Bag' }],
    };
    const v2Req = fakeGateway([tagged(v1Draft)]);
    const s2 = new TemplateAssistantService({ aiGateway: v2Req.gateway });
    const accepted = await s2.proposeDraftFromAi(catalog, 'rename', undefined, {
      protocolVersion: 2, retryBaseDelayMs: 0,
    });
    expect(accepted.valid).toBe(true);
    s2.dispose();

    const v3Out = fakeGateway([tagged(v3Draft(catalog))]);
    const s3 = new TemplateAssistantService({ aiGateway: v3Out.gateway });
    const rejectedV3 = await s3.proposeDraftFromAi(catalog, 'x', undefined, {
      protocolVersion: 2, retryBaseDelayMs: 0, maxRepairRetries: 0,
    });
    expect(rejectedV3.valid).toBe(false);
    expect(rejectedV3.errors.join(' ')).toContain('协议版本');
    s3.dispose();
  });

  it('injected preflight blockers reject the draft and feed the repair loop', async () => {
    const catalog = baseCatalog();
    const ai = fakeGateway([tagged(v3Draft(catalog))]);
    let hookCalls = 0;
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const repaired = await service.proposeDraftFromAi(catalog, '改表', undefined, {
      protocolVersion: 3,
      retryBaseDelayMs: 0,
      schemaMigrationPreflight: () => {
        hookCalls += 1;
        return hookCalls === 1 ? ['sqlite 预检阻塞：示例'] : [];
      },
    });
    expect(repaired.valid).toBe(true);
    expect(ai.requests).toHaveLength(2);
    expect(repaired.repairRetriesUsed).toBe(1);
    service.dispose();

    const ai2 = fakeGateway([tagged(v3Draft(catalog))]);
    const s2 = new TemplateAssistantService({ aiGateway: ai2.gateway });
    const blocked = await s2.proposeDraftFromAi(catalog, '改表', undefined, {
      protocolVersion: 3,
      retryBaseDelayMs: 0,
      maxRepairRetries: 0,
      schemaMigrationPreflight: () => ['always blocked'],
    });
    expect(blocked.valid).toBe(false);
    expect(blocked.errors.join(' ')).toContain('preflight');
    expect(blocked.errors.join(' ')).toContain('always blocked');
    s2.dispose();
  });
});

describe('W11-B AI-19 transport retry + repair loop', () => {
  it('retries transient 429/network failures up to 3 attempts, then succeeds', async () => {
    const catalog = baseCatalog();
    const ai = fakeGateway([
      httpError(429, 'HTTP 429 Too Many Requests'),
      new Error('fetch failed'),
      tagged(v3Draft(catalog)),
    ]);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const result = await service.proposeDraftFromAi(catalog, '改表', undefined, {
      protocolVersion: 3, retryBaseDelayMs: 0,
    });
    expect(result.valid).toBe(true);
    expect(ai.requests).toHaveLength(3);
    service.dispose();
  });

  it('does not retry terminal 401 failures', async () => {
    const catalog = baseCatalog();
    const ai = fakeGateway([httpError(401, 'HTTP 401 Unauthorized')]);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const result = await service.proposeDraftFromAi(catalog, '改表', undefined, {
      protocolVersion: 3, retryBaseDelayMs: 0,
    });
    expect(result.valid).toBe(false);
    expect(ai.requests).toHaveLength(1);
    service.dispose();
  });

  it('repairs parse failures by feeding the error back (default maxRepairRetries=1)', async () => {
    const catalog = baseCatalog();
    const ai = fakeGateway(['这不是 JSON', tagged(v3Draft(catalog))]);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const result = await service.proposeDraftFromAi(catalog, '改表', undefined, {
      protocolVersion: 3, retryBaseDelayMs: 0,
    });
    expect(result.valid).toBe(true);
    expect(result.repairRetriesUsed).toBe(1);
    expect(ai.requests).toHaveLength(2);
    const secondMessages = ai.requests[1]!.messages.map((m) => m.content).join('\n');
    expect(secondMessages).toContain('修复要求');
    service.dispose();
  });

  it('honors maxRepairRetries=0 (single attempt on parse failure)', async () => {
    const catalog = baseCatalog();
    const ai = fakeGateway(['garbage']);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const result = await service.proposeDraftFromAi(catalog, '改表', undefined, {
      protocolVersion: 3, retryBaseDelayMs: 0, maxRepairRetries: 0,
    });
    expect(result.valid).toBe(false);
    expect(ai.requests).toHaveLength(1);
    service.dispose();
  });

  it('operations path also repairs malformed JSON once', async () => {
    const catalog = baseCatalog();
    const ai = fakeGateway([
      '{not json',
      JSON.stringify([{ kind: 'add_column', sheetKey: 'sheet_characters', columnName: 'Mood' }]),
    ]);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const compiled = await service.proposeChangesFromAi(catalog, 'add Mood', undefined, { retryBaseDelayMs: 0 });
    expect(compiled.valid).toBe(true);
    expect(ai.requests).toHaveLength(2);
    service.dispose();
  });
});

describe('W11-B AI-23 legacy v2 migration + active-protocol placeholders', () => {
  it('migrates v2 envelope/whitelist cards to v3, keeps custom cards, drops duplicates', () => {
    const migrated = migrateLegacyV2ProtocolSegments([
      { role: 'SYSTEM', content: '严格使用 protocolVersion=2、mode="modify_current_template_incremental"、atomic=true。' },
      { role: 'USER', content: '用户自定义卡，不要动我。' },
      { role: 'SYSTEM', content: '另一张旧卡：protocolVersion=2' },
    ]);
    expect(migrated).toHaveLength(2);
    expect(migrated[0]?.content).toContain('protocolVersion=3');
    expect(migrated[0]?.content).not.toContain('modify_current_template_incremental');
    expect(migrated[1]?.content).toBe('用户自定义卡，不要动我。');
    expect(isLegacyV2ProtocolSegment({ role: 'USER', content: 'protocolVersion=2' })).toBe(true);
    expect(isLegacyV2ProtocolSegment({ role: 'USER', content: '普通自定义卡' })).toBe(false);
    // Idempotent: v3 cards carry no v2 fingerprints.
    const again = migrateLegacyV2ProtocolSegments(migrated);
    expect(again).toEqual(migrated);
  });

  it('buildTemplateAssistantMessages migrates legacy v2 segments only for v3 requests', () => {
    const catalog = baseCatalog();
    const messages = buildTemplateAssistantMessages({
      catalog,
      currentSheetKey: 'sheet_characters',
      userRequest: '改表',
      promptSegments: [
        { role: 'SYSTEM', content: '严格使用 protocolVersion=2、mode="modify_current_template_incremental"' },
      ],
    });
    const joined = messages.map((m) => m.content).join('\n');
    expect(joined).not.toContain('modify_current_template_incremental');
    expect(joined).toContain('single_sheet_full_replace');
  });

  it('operations path expands $1-$4 with the active (default v3) payload, not hardcoded v2', async () => {
    const catalog = baseCatalog();
    const ai = fakeGateway([
      JSON.stringify([{ kind: 'add_column', sheetKey: 'sheet_characters', columnName: 'Mood' }]),
    ]);
    const service = new TemplateAssistantService({ aiGateway: ai.gateway });
    const compiled = await service.proposeChangesFromAi(catalog, 'add Mood', undefined, {
      retryBaseDelayMs: 0,
      promptSegments: [{ role: 'SYSTEM', content: 'proto=$4 all=$3' }],
    });
    expect(compiled.valid).toBe(true);
    const first = ai.requests[0]!.messages.map((m) => m.content).join('\n');
    expect(first).toContain('"protocolVersion":3');
    // v3 payload includes DDL snapshots.
    expect(first).toContain('CREATE TABLE characters');
    service.dispose();
  });
});

describe('W11-B AI-21 custom DDL preservation', () => {
  it('add_column appends to custom DDL preserving constraints and comments', () => {
    const service = new TemplateAssistantService();
    const result = service.compileProposal(baseCatalog(), [
      { kind: 'add_column', sheetKey: 'sheet_characters', columnName: 'Mood' },
    ]);
    expect(result.valid).toBe(true);
    const ddl = sheetOf(result.previewCatalog!, 'sheet_characters').sourceData.ddl ?? '';
    expect(ddl).toContain('name TEXT NOT NULL UNIQUE');
    expect(ddl).toContain('-- 姓名');
    expect(ddl).toContain('CONSTRAINT uq_characters_name UNIQUE (name)');
    expect(ddl).toContain('mood');
    service.dispose();
  });

  it('drop_column removes only that column definition from custom DDL', () => {
    const service = new TemplateAssistantService();
    const result = service.compileProposal(baseCatalog(), [
      { kind: 'drop_column', sheetKey: 'sheet_characters', columnName: 'Role' },
    ]);
    expect(result.valid).toBe(true);
    const ddl = sheetOf(result.previewCatalog!, 'sheet_characters').sourceData.ddl ?? '';
    expect(ddl).not.toContain('role TEXT');
    expect(ddl).toContain('NOT NULL UNIQUE');
    expect(ddl).toContain('CONSTRAINT uq_characters_name UNIQUE (name)');
    service.dispose();
  });

  it('rename_column syncs only the DDL comment, preserving the definition', () => {
    const service = new TemplateAssistantService();
    const result = service.compileProposal(baseCatalog(), [
      { kind: 'rename_column', sheetKey: 'sheet_characters', columnName: 'Name', newColumnName: 'FullName' },
    ]);
    expect(result.valid).toBe(true);
    const ddl = sheetOf(result.previewCatalog!, 'sheet_characters').sourceData.ddl ?? '';
    expect(ddl).toContain('name TEXT NOT NULL UNIQUE');
    expect(ddl).toContain('-- FullName');
    expect(ddl).toContain('CONSTRAINT uq_characters_name UNIQUE (name)');
    service.dispose();
  });

  it('rename_sheet preserves existing DDL byte-for-byte', () => {
    const service = new TemplateAssistantService();
    const result = service.compileProposal(baseCatalog(), [
      { kind: 'rename_sheet', sheetKey: 'sheet_characters', sheetName: 'People' },
    ]);
    expect(result.valid).toBe(true);
    expect(sheetOf(result.previewCatalog!, 'sheet_characters').sourceData.ddl).toBe(CUSTOM_DDL);
    service.dispose();
  });

  it('compiler patch_sheet_schema add/drop without patch.ddl patches custom DDL in place', () => {
    const catalog = baseCatalog();
    const added = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_schema', sheetKey: 'sheet_characters',
        patch: { addColumns: [{ name: 'Mood' }] },
      }]),
    });
    const addedDdl = sheetOf(added.candidateData, 'sheet_characters').sourceData.ddl ?? '';
    expect(addedDdl).toContain('NOT NULL UNIQUE');
    expect(addedDdl).toContain('CONSTRAINT uq_characters_name UNIQUE (name)');
    expect(addedDdl).toContain('mood');

    const dropped = compileTemplateAssistantDraft({
      catalog,
      draft: v2Draft(catalog, [{
        op: 'patch_sheet_schema', sheetKey: 'sheet_characters',
        patch: { deleteColumns: ['Role'] },
      }]),
    });
    const droppedDdl = sheetOf(dropped.candidateData, 'sheet_characters').sourceData.ddl ?? '';
    expect(droppedDdl).not.toContain('role TEXT');
    expect(droppedDdl).toContain('CONSTRAINT uq_characters_name UNIQUE (name)');
  });
});

describe('W11-B AI-18/AI-24/AI-28 visualizer assistant', () => {
  it('default prompt segments are the rich v3 pseudo-role template', () => {
    const segments = buildDefaultPromptSegments();
    expect(segments).toHaveLength(10);
    const joined = segments.map((s) => s.content).join('\n');
    expect(joined).toContain('protocolVersion=3');
    expect(joined).toContain('single_sheet_full_replace');
    expect(joined).toContain('$1');
  });

  it('mapProposalToSessionResult sorts by orderNo and marks drop/update_ddl/locks high-risk', () => {
    const catalog = baseCatalog();
    // Deliberately insert inventory (orderNo 1) before characters (orderNo 0).
    const preview: TableCatalog = {
      mate: catalog.mate,
      sheet_inventory: sheetOf(catalog, 'sheet_inventory'),
      sheet_characters: sheetOf(catalog, 'sheet_characters'),
    };
    const proposal = {
      valid: true,
      operations: [
        { kind: 'drop_column', sheetKey: 'sheet_characters', columnName: 'Role' },
        { kind: 'update_ddl', sheetKey: 'sheet_inventory', ddl: 'CREATE TABLE inventory (row_id INTEGER PRIMARY KEY, item TEXT);' },
        { kind: 'drop_sheet', sheetKey: 'sheet_inventory' },
      ],
      previewCatalog: preview,
      errors: [],
      warnings: [],
      baseCatalogFingerprint: computeCatalogFingerprint(catalog),
      lockChanges: [{ sheetKey: 'sheet_characters', rows: [{ rowIndex: 0, locked: true }], columns: [], cells: [] }],
    } as unknown as TemplateProposalCompileResult;
    const result = mapProposalToSessionResult(proposal, 'sheet_characters');
    const compileResult = result.compileResult as Record<string, unknown>;
    expect(compileResult['orderedSheetKeys']).toEqual(['sheet_characters', 'sheet_inventory']);
    expect(compileResult['lockChanges']).toHaveLength(1);
    const risks = compileResult['highRiskItems'] as Array<{ type: string; label: string }>;
    expect(risks.some((r) => r.type === 'drop_column' && r.label.includes('Role'))).toBe(true);
    expect(risks.some((r) => r.type === 'update_ddl')).toBe(true);
    expect(risks.some((r) => r.type === 'drop_sheet')).toBe(true);
    expect(risks.some((r) => r.type === 'patch_sheet_locks')).toBe(true);
    const diff = compileResult['diff'] as { patchedSchemaSheets: Array<{ changes: string[] }>; patchedLockSheets: unknown[] };
    const allChanges = diff.patchedSchemaSheets.flatMap((group) => group.changes);
    expect(allChanges).toContain('删除列: Role');
    expect(allChanges).toContain('DDL 已更新');
    expect(diff.patchedLockSheets).toHaveLength(1);
  });

  it('diff groups include order/global/lock groups and high-risk builder covers row-id guard', () => {
    const result = {
      aiRawText: '',
      draft: { summary: 's', warnings: [], selectedSheetKey: 'sheet_characters', operations: [] },
      compileResult: {
        candidateData: {},
        orderedSheetKeys: [],
        deletedSheetKeys: [],
        lockChanges: [],
        diff: {
          addedSheets: [],
          deletedSheets: [{ sheetKey: 'sheet_inventory', name: 'Inventory' }],
          renamedSheets: [],
          movedSheets: [{ sheetKey: 'sheet_inventory', name: 'Inventory', fromIndex: 1, toIndex: 0 }],
          patchedContentSheets: [{ sheetKey: 'sheet_characters', name: 'Characters', changes: ['改单元格: 第1行.Name'] }],
          patchedSourceDataSheets: [],
          patchedUpdateConfigSheets: [],
          patchedExportConfigSheets: [],
          patchedSchemaSheets: [{ sheetKey: 'sheet_characters', name: 'Characters', changes: ['删除列: Role', 'DDL 已更新'] }],
          patchedLockSheets: [{ sheetKey: 'sheet_characters', name: 'Characters', changes: ['锁定第1行'] }],
          globalInjectionChanged: true,
        },
        highRiskItems: [{ type: 'delete_sheet', label: '删除表: Inventory' }],
      },
      rounds: [],
      session: {
        stopReason: 'completed',
        repairRetriesUsed: 0,
        v3RowIdGuardFindings: [{ sheetKey: 'sheet_characters', missingRowIds: ['2'] }],
      },
    } as unknown as TemplateAssistantSessionResult_ACU;

    const groups = buildVisualizerAssistantDiffGroups(result, 'sheet_characters');
    const keys = groups.map((g) => g.key);
    expect(keys).toContain('order');
    expect(keys).toContain('global');
    expect(keys).toContain('locks');
    expect(groups.find((g) => g.key === 'global')?.items.join(' ')).toContain('全局注入配置');

    const risks = buildVisualizerAssistantHighRiskItems(result, 'sheet_characters');
    expect(risks.some((r) => r.type === 'v3_row_id_set_reduction')).toBe(true);
    expect(risks.some((r) => r.label.includes('删除列'))).toBe(true);
    expect(risks.some((r) => r.label.includes('更新 DDL'))).toBe(true);
    expect(risks.some((r) => r.label.includes('全局注入配置'))).toBe(true);
    // Service delete_sheet item dedupes against the diff-derived one.
    expect(risks.filter((r) => r.label.includes('删除表'))).toHaveLength(1);
  });

  it('priorTurns builder keeps same-anchor finals with failure annotation', () => {
    const makeFinal = (anchor: string, userRequest: string, raw: string, failure?: string): VisualizerAssistantTurn => ({
      id: `f-${anchor}-${userRequest}`,
      type: 'final',
      userRequest,
      anchorSheetKey: anchor,
      createdAt: 1,
      baselineFingerprint: 'fp',
      result: {
        aiRawText: raw,
        draft: { summary: '', warnings: [], selectedSheetKey: anchor, operations: [] },
        rounds: [],
        session: {
          stopReason: failure ? 'repair_retry_capped' : 'completed',
          repairRetriesUsed: 0,
          ...(failure ? { lastFailure: { kind: 'validate', message: failure } } : {}),
        },
      },
    });
    const turns: VisualizerAssistantTurn[] = [
      { id: 'u1', type: 'user', userRequest: 'earlier', anchorSheetKey: 'sheet_characters', createdAt: 0 },
      makeFinal('sheet_characters', 'first ask', 'first raw', 'bad draft'),
      makeFinal('sheet_inventory', 'other anchor ask', 'other raw'),
    ];
    const prior = buildVisualizerAssistantPriorTurns(turns, 'sheet_characters');
    expect(prior).toHaveLength(1);
    expect(prior[0]?.user).toContain('first ask');
    expect(prior[0]?.user).toContain('上一轮输出未通过本地校验');
    expect(prior[0]?.assistant).toBe('first raw');
  });
});
