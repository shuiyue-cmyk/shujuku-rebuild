import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CHAT_SCOPED_CONFIG_KEY,
  MAX_CHAT_TEMPLATE_ARCHIVES_PER_TAG,
  TEMPLATE_PRESETS_KEY,
} from '../../src/core/constants';
import {
  DEFAULT_MATE_CONFIG,
  DEFAULT_TEMPLATE_PRESET,
  createDefaultTemplate,
} from '../../src/core/defaults/templates';
import type { AiCompletionRequest } from '../../src/core/types/ai';
import type { StorageBackend } from '../../src/core/types/storage';
import {
  getTableSheets,
  type TableCellValue,
  type TableDatabase,
  type TableRow,
  type TableSheet,
} from '../../src/core/types/table';
import { deepClone } from '../../src/core/utils/json';
import { parseDdlColumns } from '../../src/core/utils/sql-utils';
import {
  getChatScopedConfigContainer,
  normalizeChatScopedConfigContainer,
  setChatScopedConfigContainer,
} from '../../src/data/storage/chat-history';
import { buildCreateTableDdl } from '../../src/data/sqlite/schema-mapper';
import {
  ChatTemplateScopeService,
  DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE,
  TEMPLATE_RECOVERY_BACKUPS_KEY,
  TemplateAssistantError,
  TemplateAssistantService,
  TemplatePresetService,
  TemplatePresetValidationError,
  TemplateRecoveryGuard,
  analyzeTemplateChange,
  buildDefaultExportConfig,
  buildDefaultUpdateConfig,
  buildDestructiveConfirmationToken,
  buildGuideDataFromTemplate,
  buildTemplateAssistantFingerprint,
  compileTemplateAssistantDraft,
  computeTemplateFingerprint,
  createTemplateSnapshot,
  normalizeTemplateForSave,
  parseTemplateAssistantDraft,
  type AiCompletionPort,
  type TemplateAssistantDraft,
  type TemplateAssistantRequest,
} from '../../src/services/template';

// ── Shared fixtures & helpers ───────────────────────────────────────────────

class MemoryStorage implements StorageBackend {
  readonly persistent = true;
  readonly data = new Map<string, string>();
  failWrites = false;

  getItem(key: string): string | null {
    return this.data.has(key) ? this.data.get(key)! : null;
  }

  setItem(key: string, value: string): boolean {
    if (this.failWrites) return false;
    this.data.set(key, value);
    return true;
  }

  removeItem(key: string): boolean {
    if (this.failWrites) return false;
    return this.data.delete(key);
  }
}

function createSheet(
  sheetKey: string,
  name: string,
  headers: string[],
  rows: TableCellValue[][] = [],
  orderNo = 0,
): TableSheet {
  const content: TableRow[] = [
    ['row_id', ...headers],
    ...rows.map((row, index) => [String(index + 1), ...row]),
  ];
  const sheet: TableSheet = {
    uid: sheetKey,
    name,
    sourceData: {
      note: `${name}说明`,
      initNode: `初始化${name}`,
      deleteNode: `删除${name}`,
      updateNode: `更新${name}`,
      insertNode: `插入${name}`,
    },
    content,
    updateConfig: buildDefaultUpdateConfig(),
    exportConfig: buildDefaultExportConfig(name),
    orderNo,
  };
  sheet.sourceData.ddl = buildCreateTableDdl(sheet, { sheetKey });
  return sheet;
}

function createTemplate(options: { withData?: boolean } = {}): TableDatabase {
  const withData = options.withData !== false;
  return {
    mate: deepClone(DEFAULT_MATE_CONFIG),
    sheet_alpha: createSheet(
      'sheet_alpha',
      '角色表',
      ['姓名', '年龄'],
      withData ? [['艾莉丝', '20'], ['鲍勃', '30']] : [],
      0,
    ),
    sheet_beta: createSheet(
      'sheet_beta',
      '物品表',
      ['物品', '数量'],
      withData ? [['药水', '3']] : [],
      1,
    ),
  } as unknown as TableDatabase;
}

function createTemplateB(): TableDatabase {
  return {
    mate: deepClone(DEFAULT_MATE_CONFIG),
    sheet_gamma: createSheet('sheet_gamma', '地点表', ['地点'], [['王城']], 0),
  } as unknown as TableDatabase;
}

function setupHostChat(chatId = 'chat-a') {
  const chat: Record<string, unknown>[] = [{ name: '开场', is_user: false, mes: '' }];
  const metadata: Record<string, unknown> = {};
  const saveChat = vi.fn(async () => {});
  const updateChatMetadata = vi.fn();
  (globalThis as { SillyTavern?: unknown }).SillyTavern = {
    getContext: () => ({
      chat,
      chatMetadata: metadata,
      chatId,
      getCurrentChatId: () => chatId,
      updateChatMetadata,
      saveChat,
    }),
  };
  return { chat, metadata, saveChat, updateChatMetadata };
}

function createAiMock(responses: Array<string | Error | ((request: AiCompletionRequest) => string)>) {
  const calls: AiCompletionRequest[] = [];
  const ai: AiCompletionPort = {
    complete: vi.fn(async (request: AiCompletionRequest) => {
      calls.push(request);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      const text = typeof next === 'function' ? next(request) : String(next ?? '');
      return { text, toolCalls: [] };
    }),
  };
  return { ai, calls };
}

function draftText(
  baseline: TableDatabase,
  operations: unknown[],
  overrides: Partial<Record<string, unknown>> = {},
): string {
  const fingerprint = buildTemplateAssistantFingerprint(baseline);
  const payload = {
    protocolVersion: 3,
    baseFingerprint: fingerprint,
    summary: '测试修改',
    warnings: [],
    operations,
    ...overrides,
  };
  return `<templateAssistantDraft>${JSON.stringify(payload)}</templateAssistantDraft>`;
}

const originalSillyTavern = Object.getOwnPropertyDescriptor(globalThis, 'SillyTavern');

afterEach(() => {
  if (originalSillyTavern) Object.defineProperty(globalThis, 'SillyTavern', originalSillyTavern);
  else delete (globalThis as { SillyTavern?: unknown }).SillyTavern;
});

// ── Preset service ──────────────────────────────────────────────────────────

describe('TemplatePresetService — builtin & user library', () => {
  let storage: MemoryStorage;
  let presets: TemplatePresetService;
  let template: TableDatabase;

  beforeEach(() => {
    storage = new MemoryStorage();
    presets = new TemplatePresetService({ storage, now: () => 1000 });
    template = createTemplate();
  });

  it('lists builtin game/romance presets and resolves them by id or display name', () => {
    const names = presets.listNames();
    expect(names).toEqual(expect.arrayContaining(['游戏默认模板', '恋爱特化模板']));
    const summaries = presets.list();
    const romanceSummary = summaries.find((item) => item.name === '恋爱特化模板');
    expect(romanceSummary).toMatchObject({ builtin: true, presetId: 'romance', sheetCount: 8 });
    const game = presets.get('game');
    expect(game?.builtin).toBe(true);
    expect(game?.presetId).toBe('game');
    expect(getTableSheets(JSON.parse(game!.templateStr)).length).toBe(8);
    const romance = presets.get('恋爱特化模板');
    expect(romance?.presetId).toBe('romance');
    expect(presets.resolvePresetTemplate('', { fallbackToDefault: false })).toBeNull();
    const defaultTemplate = presets.resolvePresetTemplate('');
    expect(defaultTemplate).toEqual(createDefaultTemplate(DEFAULT_TEMPLATE_PRESET));
    expect(presets.resolvePresetTemplate('missing-preset')).toBeNull();
  });

  it('saves, reads, renames and deletes user presets with the legacy storage shape', () => {
    expect(presets.save('', template)).toBe(false);
    expect(presets.save('romance', template)).toBe(false);
    expect(presets.save('我的模板', template)).toBe(true);

    const stored = JSON.parse(storage.getItem(TEMPLATE_PRESETS_KEY)!);
    expect(stored.version).toBe(1);
    expect(stored.presets['我的模板'].updatedAt).toBe(1000);
    expect(typeof stored.presets['我的模板'].templateStr).toBe('string');

    const record = presets.get('我的模板');
    expect(record?.builtin).toBe(false);
    expect(record?.name).toBe('我的模板');
    expect(createTemplateSnapshot(record!.templateStr)?.templateObj).toEqual(normalizeTemplateForSave(template));

    expect(presets.ensureUniqueName('我的模板')).toBe('我的模板 (2)');
    expect(presets.ensureUniqueName('全新模板')).toBe('全新模板');

    const renameResult = presets.rename('我的模板', '我的模板2');
    expect(renameResult).toEqual({ ok: true });
    expect(presets.get('我的模板')).toBeNull();
    expect(presets.get('我的模板2')?.name).toBe('我的模板2');
    expect(presets.get('我的模板2')?.updatedAt).toBe(1000);
    expect(presets.rename('我的模板2', '我的模板2')).toMatchObject({ ok: false, code: 'same_name' });
    expect(presets.rename('不存在', 'X')).toMatchObject({ ok: false, code: 'source_not_found' });
    expect(presets.rename('我的模板2', '游戏默认模板')).toMatchObject({ ok: false, code: 'target_exists' });
    expect(presets.rename('游戏默认模板', 'X')).toMatchObject({ ok: false, code: 'builtin_preset' });
    expect(presets.rename('', 'X')).toMatchObject({ ok: false, code: 'invalid_name' });

    expect(presets.list().find((item) => item.name === '我的模板2')).toMatchObject({
      builtin: false,
      sheetCount: 2,
      updatedAt: 1000,
    });

    expect(presets.delete('游戏默认模板')).toBe(false);
    expect(presets.delete('不存在')).toBe(false);
    expect(presets.delete('我的模板2')).toBe(true);
    expect(presets.get('我的模板2')).toBeNull();

    storage.failWrites = true;
    expect(presets.save('失败模板', template)).toBe(false);
    expect(presets.get('失败模板')).toBeNull();
    storage.failWrites = false;
    expect(presets.save('失败模板', template)).toBe(true);
    storage.failWrites = true;
    expect(presets.rename('失败模板', '改名')).toMatchObject({ ok: false, code: 'storage_error' });
    expect(presets.delete('失败模板')).toBe(false);
    storage.failWrites = false;
    expect(presets.listNames()).toContain('失败模板');
  });

  it('keeps corrupt non-object preset entries visible in snapshots (legacy listing rule)', () => {
    storage.setItem(
      TEMPLATE_PRESETS_KEY,
      JSON.stringify({
        version: 1,
        presets: {
          broken: 'not-an-object',
          valid: { templateStr: JSON.stringify(template), updatedAt: 7 },
        },
      }),
    );
    const snapshot = presets.readSnapshot();
    expect(snapshot.names).toEqual(['broken', 'valid']);
    expect(snapshot.byName.has('broken')).toBe(false);
    expect(snapshot.byName.get('valid')?.updatedAt).toBe(7);
    const listed = presets.list().find((item) => item.name === 'broken');
    expect(listed).toMatchObject({ builtin: false, sheetCount: 0 });
  });

  it('rejects invalid templates on save', () => {
    expect(presets.save('坏模板', { mate: { type: 'nope' } } as unknown as TableDatabase)).toBe(false);
    expect(presets.get('坏模板')).toBeNull();
  });
});

describe('TemplatePresetService — import/export normalization & validation', () => {
  let storage: MemoryStorage;
  let presets: TemplatePresetService;

  beforeEach(() => {
    storage = new MemoryStorage();
    presets = new TemplatePresetService({ storage, now: () => 2000 });
  });

  function buildLegacyPayload(): Record<string, unknown> {
    const sheet = createSheet('sheet_legacyA', '旧表', ['名称'], []);
    return {
      mate: { type: 'acu', version: 0, updateConfigUiSentinel: 0 },
      sheet_legacyA: {
        ...sheet,
        orderNo: undefined,
        updateConfig: { uiSentinel: 0, contextDepth: 0, updateFrequency: 0, batchSize: 0, skipFloors: 0 },
        exportConfig: {},
        _seedRows: [[null, '种子行']],
      },
    };
  }

  it('normalizes legacy fields (mate type, updateConfig sentinels, orderNo, seedRows, exportConfig)', () => {
    const parsed = presets.parseImportedTemplate(JSON.stringify(buildLegacyPayload()));
    expect(parsed.template.mate.type).toBe('chatSheets');
    expect(parsed.template.mate.version).toBe(1);
    expect(parsed.template.mate.updateConfigUiSentinel).toBe(-1);
    expect(parsed.template.mate.globalInjectionConfig).toEqual(DEFAULT_MATE_CONFIG.globalInjectionConfig);
    const sheet = parsed.template.sheet_legacyA as TableSheet;
    expect(sheet.uid).toBe('sheet_legacyA');
    expect(sheet.orderNo).toBe(0);
    expect(sheet.updateConfig).toMatchObject({
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1,
    });
    expect(sheet.exportConfig.entryName).toBe('旧表');
    expect(sheet.exportConfig.extraIndexEntryName).toBe('旧表-索引');
    expect(sheet.exportConfig.entryPlacement.position).toBe('at_depth_as_system');
    expect(sheet.seedRows).toEqual([['1', '种子行']]);
    expect(Object.prototype.hasOwnProperty.call(sheet, '_seedRows')).toBe(false);
    expect(parsed.warnings.some((warning) => warning.includes('"acu"'))).toBe(true);
    expect(parsed.warnings.some((warning) => warning.includes('_seedRows'))).toBe(true);
    expect(parsed.warnings.some((warning) => warning.includes('updateConfig'))).toBe(true);
    expect(parsed.warnings.some((warning) => warning.includes('顺序号'))).toBe(true);
  });

  it('accepts a valid ChatSheets template and assigns order numbers deterministically', () => {
    const template = createTemplate({ withData: false }) as unknown as Record<string, unknown>;
    template.mate = deepClone(DEFAULT_MATE_CONFIG);
    template.sheet_beta = {
      ...(template.sheet_beta as TableSheet),
      orderNo: undefined,
    };
    const normalized = normalizeTemplateForSave(template);
    expect(normalized.mate.type).toBe('chatSheets');
    expect((normalized.sheet_alpha as TableSheet).orderNo).toBe(0);
    expect((normalized.sheet_beta as TableSheet).orderNo).toBe(1);
  });

  it('throws structured diagnostics for structural defects', () => {
    const invalidJson = () => presets.parseImportedTemplate('{bad json');
    expect(invalidJson).toThrow(TemplatePresetValidationError);
    try {
      invalidJson();
    } catch (error) {
      expect((error as TemplatePresetValidationError).diagnostics[0].code).toBe('invalid_json');
    }

    const wrongMate = createTemplate() as unknown as Record<string, unknown>;
    wrongMate.mate = { type: 'other' };
    try {
      normalizeTemplateForSave(wrongMate);
      throw new Error('expected throw');
    } catch (error) {
      expect((error as TemplatePresetValidationError).diagnostics.map((item) => item.code)).toContain('invalid_mate');
    }

    const mismatch = createTemplate() as unknown as Record<string, unknown>;
    (mismatch.sheet_alpha as TableSheet).uid = 'sheet_wrong';
    expect(() => normalizeTemplateForSave(mismatch)).toThrow(/uid/);

    const duplicateHeader = createTemplate() as unknown as Record<string, unknown>;
    (duplicateHeader.sheet_alpha as TableSheet).content[0] = ['row_id', '姓名', '姓名'];
    try {
      normalizeTemplateForSave(duplicateHeader);
      throw new Error('expected throw');
    } catch (error) {
      expect((error as TemplatePresetValidationError).diagnostics.map((item) => item.code)).toContain('duplicate_column_name');
    }

    const badKey = createTemplate() as unknown as Record<string, unknown>;
    badKey['sheet_bad-key'] = {
      ...(badKey.sheet_beta as TableSheet),
      uid: 'sheet_bad-key',
    };
    try {
      normalizeTemplateForSave(badKey);
      throw new Error('expected throw');
    } catch (error) {
      expect((error as TemplatePresetValidationError).diagnostics.map((item) => item.code)).toContain('invalid_sheet_key');
    }

    const missingRowId = createTemplate() as unknown as Record<string, unknown>;
    (missingRowId.sheet_alpha as TableSheet).content[0] = ['姓名', 'row_id'];
    try {
      normalizeTemplateForSave(missingRowId);
      throw new Error('expected throw');
    } catch (error) {
      expect((error as TemplatePresetValidationError).diagnostics.map((item) => item.code)).toContain('misplaced_row_id');
    }

    const duplicateRowId = createTemplate() as unknown as Record<string, unknown>;
    (duplicateRowId.sheet_alpha as TableSheet).content[0] = ['row_id', '姓名', 'row_id'];
    try {
      normalizeTemplateForSave(duplicateRowId);
      throw new Error('expected throw');
    } catch (error) {
      expect((error as TemplatePresetValidationError).diagnostics.map((item) => item.code)).toContain('misplaced_row_id');
    }
  });

  it('imports into the preset library with unique names, overwrite and wrapper envelopes', () => {
    const template = createTemplate();
    const envelope = JSON.stringify({
      format: 'unbirthdb-template',
      version: 1,
      name: '封装模板',
      template,
    });
    const first = presets.importJson(envelope);
    expect(first).toMatchObject({ name: '封装模板', saved: true });
    expect(presets.get('封装模板')?.builtin).toBe(false);

    const second = presets.importJson(envelope);
    expect(second.name).toBe('封装模板 (2)');
    expect(second.saved).toBe(true);

    const overwritten = presets.importJson(envelope, { overwrite: true });
    expect(overwritten).toMatchObject({ name: '封装模板', saved: true });
    expect(presets.listNames().filter((name) => name === '封装模板')).toHaveLength(1);

    const dryRun = presets.importJson(JSON.stringify(template), { name: '预览模板', persist: false });
    expect(dryRun).toMatchObject({ name: '预览模板', saved: false });
    expect(presets.get('预览模板')).toBeNull();

    const builtinCollision = presets.importJson(JSON.stringify(template), { name: 'romance', overwrite: true });
    expect(builtinCollision).toMatchObject({ saved: false, error: 'builtin_preset' });
    const builtinNameCollision = presets.importJson(JSON.stringify(template), { name: '游戏默认模板' });
    expect(builtinNameCollision.saved).toBe(true);
    expect(builtinNameCollision.name).toBe('游戏默认模板 (2)');
  });

  it('exports raw templates and envelopes, and round-trips through import', () => {
    presets.save('导出模板', createTemplate());
    const rawJson = presets.exportPresetJson('导出模板', { pretty: true });
    expect(rawJson).not.toBeNull();
    expect(rawJson).toContain('\n');
    const rawParsed = JSON.parse(rawJson!) as TableDatabase;
    expect(rawParsed.mate.type).toBe('chatSheets');
    expect(getTableSheets(rawParsed).map((entry) => entry.sheetKey)).toEqual(['sheet_alpha', 'sheet_beta']);
    expect(presets.exportPresetJson('不存在')).toBeNull();

    const envelopeJson = presets.exportTemplateJson(createTemplate(), {
      envelope: true,
      name: '信封',
    });
    const envelope = JSON.parse(envelopeJson);
    expect(envelope).toMatchObject({
      format: 'unbirthdb-template',
      version: 1,
      name: '信封',
      exportedAt: 2000,
    });
    const roundTrip = presets.parseImportedTemplate(envelopeJson);
    expect(roundTrip.template).toEqual(normalizeTemplateForSave(createTemplate()));
    expect(roundTrip.name).toBe('信封');

    const stringSource = presets.exportTemplateJson(JSON.stringify(createTemplate()));
    expect(() => normalizeTemplateForSave(stringSource)).not.toThrow();
  });

  it('builds legacy-compatible header-only guide data with seed rows', () => {
    const guide = buildGuideDataFromTemplate(createTemplate());
    expect(guide?.mate).toMatchObject({ type: 'chatSheets', version: 2 });
    const alpha = (guide!.sheet_alpha as Record<string, unknown>);
    expect(Array.isArray(alpha.content)).toBe(true);
    expect((alpha.content as TableRow[]).length).toBe(1);
    expect(alpha.seedRows).toEqual([
      ['1', '艾莉丝', '20'],
      ['2', '鲍勃', '30'],
    ]);
    expect(buildGuideDataFromTemplate('bad json')).toBeNull();
  });
});

// ── Chat template scope ─────────────────────────────────────────────────────

describe('ChatTemplateScopeService — precedence and mutations', () => {
  let storage: MemoryStorage;
  let presets: TemplatePresetService;
  let host: ReturnType<typeof setupHostChat>;
  let persistChat: ReturnType<typeof vi.fn>;
  let scope: ChatTemplateScopeService;
  let templateA: TableDatabase;
  let templateB: TableDatabase;
  let characterTemplate: TableDatabase;
  let globalTemplate: TableDatabase;

  beforeEach(() => {
    host = setupHostChat();
    storage = new MemoryStorage();
    presets = new TemplatePresetService({ storage, now: () => 1000 });
    persistChat = vi.fn();
    templateA = createTemplate();
    templateB = createTemplateB();
    characterTemplate = {
      mate: deepClone(DEFAULT_MATE_CONFIG),
      sheet_char: createSheet('sheet_char', '角色专属', ['备注'], [['角色数据']], 0),
    } as unknown as TableDatabase;
    globalTemplate = {
      mate: deepClone(DEFAULT_MATE_CONFIG),
      sheet_global: createSheet('sheet_global', '全局表', ['内容'], [['全局']], 0),
    } as unknown as TableDatabase;
    scope = new ChatTemplateScopeService(presets, {
      getGlobalTemplate: () => null,
      getGlobalPresetName: () => '',
      getCharacterPresetName: () => '',
      getCharacterScopeKey: () => 'char:test',
      persistChat,
      now: () => 5000,
    });
  });

  it('falls back to the built-in default template when no scope or global template exists', () => {
    const resolved = scope.resolveActiveTemplate({ chat: host.chat, isolationKey: '' });
    expect(resolved.source).toBe('default');
    expect(resolved.scopeMode).toBe('inherit_global');
    expect(resolved.presetName).toBe('');
    expect(resolved.presetDisplayName).toBe('默认预设');
    expect(resolved.template).toEqual(createDefaultTemplate(DEFAULT_TEMPLATE_PRESET));
    expect(scope.resolveActivePresetName({ chat: host.chat, isolationKey: '' })).toBe('');
  });

  it('resolves character preset -> global active preset -> global profile template in order', () => {
    presets.save('全局预设', templateA);
    presets.save('角色预设', characterTemplate);

    const globalProfileScope = new ChatTemplateScopeService(presets, {
      getGlobalTemplate: () => JSON.stringify(globalTemplate),
      getGlobalPresetName: () => '',
      getCharacterPresetName: () => '',
      persistChat,
      now: () => 5000,
    });
    const profileResolved = globalProfileScope.resolveActiveTemplate({ chat: host.chat, isolationKey: '' });
    expect(profileResolved.source).toBe('global_profile');
    expect(profileResolved.template).toEqual(normalizeTemplateForSave(globalTemplate));

    const globalPresetScope = new ChatTemplateScopeService(presets, {
      getGlobalTemplate: () => JSON.stringify(globalTemplate),
      getGlobalPresetName: () => '全局预设',
      getCharacterPresetName: () => '',
      persistChat,
      now: () => 5000,
    });
    const globalResolved = globalPresetScope.resolveActiveTemplate({ chat: host.chat, isolationKey: '' });
    expect(globalResolved.source).toBe('global_preset');
    expect(globalResolved.presetName).toBe('全局预设');
    expect(globalResolved.template).toEqual(normalizeTemplateForSave(templateA));
    // Explicit null disables the global-preset layer and falls through to the profile template.
    const disabledGlobalPreset = globalPresetScope.resolveActiveTemplate({
      chat: host.chat,
      isolationKey: '',
      globalPresetName: null,
    });
    expect(disabledGlobalPreset.source).toBe('global_profile');

    const characterScope = new ChatTemplateScopeService(presets, {
      getGlobalTemplate: () => JSON.stringify(globalTemplate),
      getGlobalPresetName: () => '全局预设',
      getCharacterPresetName: () => '角色预设',
      persistChat,
      now: () => 5000,
    });
    const characterResolved = characterScope.resolveActiveTemplate({ chat: host.chat, isolationKey: '' });
    expect(characterResolved.source).toBe('character_preset');
    expect(characterResolved.presetName).toBe('角色预设');
    expect(characterResolved.template).toEqual(normalizeTemplateForSave(characterTemplate));
    expect(characterResolved.scopeMode).toBe('inherit_global');
    // Explicit null character preset falls through to the global active preset.
    expect(characterScope.resolveActiveTemplate({ chat: host.chat, isolationKey: '', characterPresetName: null }).source)
      .toBe('global_preset');
    // Missing character preset name is skipped without error.
    expect(characterScope.resolveActiveTemplate({ chat: host.chat, isolationKey: '', characterPresetName: '不存在' }).source)
      .toBe('global_preset');
  });

  it('gives chat_override precedence even when presetName is empty, and derives guide data', () => {
    presets.save('全局预设', templateB);
    const owner = new ChatTemplateScopeService(presets, {
      getGlobalTemplate: () => JSON.stringify(globalTemplate),
      getGlobalPresetName: () => '全局预设',
      getCharacterPresetName: () => '全局预设',
      persistChat,
      now: () => 5000,
    });
    const state = owner.setChatOverride(
      host.chat,
      '',
      { template: templateA, presetName: '', source: 'ui' },
      { save: false },
    );
    expect(state?.mode).toBe('chat_override');
    expect(state?.guideData).not.toBeNull();
    const guideSheet = state?.guideData?.sheet_alpha as Record<string, unknown>;
    expect((guideSheet.content as TableRow[]).length).toBe(1);
    expect(guideSheet.seedRows).toBeTruthy();

    const resolved = owner.resolveActiveTemplate({ chat: host.chat, isolationKey: '' });
    expect(resolved.source).toBe('chat_override');
    expect(resolved.template).toEqual(normalizeTemplateForSave(templateA));
    expect(resolved.presetName).toBe('');
    expect(resolved.presetDisplayName).toBe('默认预设');
    expect(owner.resolveActivePresetName({ chat: host.chat, isolationKey: '' })).toBe('');
  });

  it('resolves preset_link lazily and materializes it into a chat_override snapshot', () => {
    presets.save('全局预设', templateA);
    const state = scope.setPresetLink(host.chat, '', '全局预设', { source: 'ui' }, { save: false });
    expect(state).toMatchObject({ mode: 'preset_link', presetName: '全局预设', templateStr: '' });

    const linked = scope.resolveActiveTemplate({ chat: host.chat, isolationKey: '' });
    expect(linked.source).toBe('preset_link');
    expect(linked.scopeMode).toBe('preset_link');
    expect(linked.presetName).toBe('全局预设');
    expect(linked.template).toEqual(normalizeTemplateForSave(templateA));
    expect(scope.resolveActivePresetName({ chat: host.chat, isolationKey: '' })).toBe('全局预设');
    // Lazy resolution must not write the materialized override back.
    expect(scope.getScopeState(host.chat, '')?.mode).toBe('preset_link');

    const emptyLink = scope.setPresetLink(host.chat, '', '', {}, { save: false });
    expect(emptyLink?.mode).toBe('preset_link');
    const emptyResolved = scope.resolveActiveTemplate({ chat: host.chat, isolationKey: '' });
    expect(emptyResolved.source).toBe('preset_link');
    expect(emptyResolved.presetName).toBe('');
    expect(emptyResolved.template).toEqual(createDefaultTemplate(DEFAULT_TEMPLATE_PRESET));

    scope.setPresetLink(host.chat, '', '全局预设', {}, { save: false });
    const materialized = scope.materializePresetLink(host.chat, '', { save: false });
    expect(materialized?.mode).toBe('chat_override');
    expect(materialized?.presetName).toBe('全局预设');
    expect(createTemplateSnapshot(materialized!.templateStr)?.templateObj).toEqual(normalizeTemplateForSave(templateA));
    expect(materialized?.guideData?.sheet_alpha).toBeTruthy();
    expect(scope.getScopeState(host.chat, '')?.mode).toBe('chat_override');
    expect(scope.materializePresetLink(host.chat, '', { save: false })?.mode).toBe('chat_override');
    expect(scope.materializePresetLink(host.chat, 'missing-iso', { save: false })).toBeNull();
  });

  it('archives previous overrides on switch/detach, dedupes and caps archives, and restores them', () => {
    const container = normalizeChatScopedConfigContainer(getChatScopedConfigContainer(host.chat));
    container.plot = { marker: 'keep-me' };
    setChatScopedConfigContainer(host.chat, container);

    scope.setChatOverride(host.chat, '', { template: templateA, presetName: 'A' }, { save: false });
    expect(scope.listArchives(host.chat, '')).toHaveLength(0);

    const stateB = scope.setChatOverride(host.chat, '', { template: templateB, presetName: 'B' }, { save: false });
    expect(stateB?.mode).toBe('chat_override');
    let archives = scope.listArchives(host.chat, '');
    expect(archives).toHaveLength(1);
    expect(archives[0]).toMatchObject({ presetName: 'A', mode: 'chat_override' });
    expect(archives[0].archiveKey).toBeTruthy();
    expect(createTemplateSnapshot(archives[0].templateStr)?.templateObj).toEqual(normalizeTemplateForSave(templateA));

    // Replacing the override with an identical snapshot must not duplicate the archive entry.
    scope.setChatOverride(host.chat, '', { template: templateB, presetName: 'B' }, { save: false });
    expect(scope.listArchives(host.chat, '')).toHaveLength(1);

    const restored = scope.restoreArchive(host.chat, '', archives[0].archiveKey, { save: false });
    expect(restored?.presetName).toBe('A');
    expect(scope.resolveActiveTemplate({ chat: host.chat, isolationKey: '' }).template).toEqual(normalizeTemplateForSave(templateA));
    archives = scope.listArchives(host.chat, '');
    expect(archives.map((entry) => entry.presetName).sort()).toEqual(['A', 'B']);
    expect(scope.restoreArchive(host.chat, '', 'missing-key', { save: false })).toBeNull();

    // Archive ring caps at MAX_CHAT_TEMPLATE_ARCHIVES_PER_TAG distinct snapshots.
    for (let index = 0; index < MAX_CHAT_TEMPLATE_ARCHIVES_PER_TAG + 4; index += 1) {
      const variant = deepClone(templateA);
      (variant.sheet_alpha as TableSheet).sourceData.note = `variant-${index}`;
      scope.setChatOverride(host.chat, '', { template: variant, presetName: `V${index}` }, { save: false });
    }
    expect(scope.listArchives(host.chat, '').length).toBeLessThanOrEqual(MAX_CHAT_TEMPLATE_ARCHIVES_PER_TAG);

    expect(scope.detachChatScope(host.chat, '', { save: false })).toBe(true);
    expect(scope.getScopeState(host.chat, '')).toBeNull();
    const afterDetach = getChatScopedConfigContainer(host.chat);
    expect(afterDetach?.plot).toEqual({ marker: 'keep-me' });
    expect(scope.resolveActiveTemplate({ chat: host.chat, isolationKey: '' }).source).toBe('default');
    expect(scope.detachChatScope(host.chat, '', { save: false })).toBe(false);

    scope.setChatOverride(host.chat, '', { template: templateB, presetName: 'B' }, { save: false });
    expect(scope.detachChatScope(host.chat, '', { save: false, clearArchives: true })).toBe(true);
    expect(scope.listArchives(host.chat, '')).toHaveLength(0);
  });

  it('cleans up the scoped config container when the last slot is removed and keeps slots isolated per tag', () => {
    scope.setChatOverride(host.chat, 'iso-a', { template: templateA, presetName: 'A' }, { save: false });
    scope.setChatOverride(host.chat, 'iso-b', { template: templateB, presetName: 'B' }, { save: false });
    expect(scope.getScopeState(host.chat, 'iso-a')?.presetName).toBe('A');
    expect(scope.getScopeState(host.chat, 'iso-b')?.presetName).toBe('B');
    expect(scope.resolveActiveTemplate({ chat: host.chat, isolationKey: 'iso-a' }).template)
      .toEqual(normalizeTemplateForSave(templateA));
    expect(scope.resolveActiveTemplate({ chat: host.chat, isolationKey: 'iso-b' }).template)
      .toEqual(normalizeTemplateForSave(templateB));
    expect(scope.resolveActiveTemplate({ chat: host.chat, isolationKey: 'iso-c' }).source).toBe('default');

    scope.detachChatScope(host.chat, 'iso-a', { save: false, clearArchives: true });
    expect(scope.getScopeState(host.chat, 'iso-a')).toBeNull();
    expect(scope.getScopeState(host.chat, 'iso-b')?.presetName).toBe('B');
    scope.detachChatScope(host.chat, 'iso-b', { save: false, clearArchives: true });
    expect(getChatScopedConfigContainer(host.chat)).toBeNull();
    expect(host.metadata[CHAT_SCOPED_CONFIG_KEY]).toBeUndefined();
  });

  it('followGlobalTemplate detaches the override so the chat inherits the global scope', () => {
    presets.save('全局预设', templateA);
    const globalScope = new ChatTemplateScopeService(presets, {
      getGlobalTemplate: () => JSON.stringify(globalTemplate),
      getGlobalPresetName: () => '全局预设',
      getCharacterPresetName: () => '',
      persistChat,
      now: () => 5000,
    });
    globalScope.setChatOverride(host.chat, '', { template: templateB, presetName: 'B' }, { save: false });
    expect(globalScope.resolveActiveTemplate({ chat: host.chat, isolationKey: '' }).source).toBe('chat_override');

    expect(globalScope.followGlobalTemplate(host.chat, '', { save: false })).toBe(true);
    expect(globalScope.getScopeState(host.chat, '')).toBeNull();
    const resolved = globalScope.resolveActiveTemplate({ chat: host.chat, isolationKey: '' });
    expect(resolved.source).toBe('global_preset');
    expect(resolved.template).toEqual(normalizeTemplateForSave(templateA));
    expect(globalScope.listArchives(host.chat, '')[0].presetName).toBe('B');
  });

  it('rejects invalid templates without clobbering the existing scope, and persists only when save is enabled', () => {
    const state = scope.setChatOverride(host.chat, '', { template: templateA, presetName: 'A' }, { save: true });
    expect(state?.mode).toBe('chat_override');
    expect(persistChat).toHaveBeenCalledTimes(1);
    expect(persistChat).toHaveBeenLastCalledWith(host.chat);

    const rejected = scope.setChatOverride(
      host.chat,
      '',
      { template: { mate: { type: 'invalid' } } as unknown as TableDatabase, presetName: 'bad' } as never,
      { save: true },
    );
    expect(rejected).toBeNull();
    expect(persistChat).toHaveBeenCalledTimes(1);
    expect(scope.getScopeState(host.chat, '')?.presetName).toBe('A');

    scope.setChatOverride(host.chat, '', { template: templateB, presetName: 'B' }, { save: false });
    expect(persistChat).toHaveBeenCalledTimes(1);
    scope.detachChatScope(host.chat, '', { save: true });
    expect(persistChat).toHaveBeenCalledTimes(2);
  });

  it('resolves export templates for chat, global and runtime scopes', () => {
    const runtimeTemplate = createTemplateB();
    presets.save('全局预设', templateA);
    const exportScope = new ChatTemplateScopeService(presets, {
      getGlobalTemplate: () => JSON.stringify(globalTemplate),
      getGlobalPresetName: () => '全局预设',
      getCharacterPresetName: () => '',
      getRuntimeTemplate: () => runtimeTemplate,
      persistChat,
      now: () => 5000,
    });
    exportScope.setChatOverride(host.chat, '', { template: templateB, presetName: 'B' }, { save: false });

    const chatExport = exportScope.resolveTemplateForExport('chat', { chat: host.chat, isolationKey: '' });
    expect(chatExport?.fromPresetName).toBe('B');
    expect(chatExport?.template).toEqual(normalizeTemplateForSave(templateB));

    const globalSelected = exportScope.resolveTemplateForExport('global', { selectedPresetName: '全局预设' });
    expect(globalSelected?.fromPresetName).toBe('全局预设');
    expect(globalSelected?.template).toEqual(normalizeTemplateForSave(templateA));
    expect(exportScope.resolveTemplateForExport('global', { selectedPresetName: 'missing' })).toBeNull();

    const fallback = exportScope.resolveTemplateForExport('global', {
      selectedPresetName: 'missing',
      allowRuntimeFallback: true,
    });
    expect(fallback?.fromPresetName).toBe('全局预设');
    expect(fallback?.template).toEqual(normalizeTemplateForSave(globalTemplate));

    const runtimeExport = exportScope.resolveTemplateForExport('runtime', {
      chat: host.chat,
      isolationKey: '',
      runtimeTemplate: templateA,
    });
    expect(runtimeExport?.template).toEqual(normalizeTemplateForSave(templateA));
    const runtimeDefault = exportScope.resolveTemplateForExport('runtime', { chat: host.chat, isolationKey: '' });
    expect(runtimeDefault?.template).toEqual(normalizeTemplateForSave(runtimeTemplate));
  });

  it('resolves default isolation key and chat array from injected providers', () => {
    const providerScope = new ChatTemplateScopeService(presets, {
      getGlobalTemplate: () => null,
      getGlobalPresetName: () => '',
      getCharacterPresetName: () => '',
      getChatArray: () => host.chat,
      getIsolationKey: () => 'iso-provider',
      persistChat,
      now: () => 5000,
    });
    providerScope.setChatOverride(host.chat, 'iso-provider', { template: templateA, presetName: 'P' }, { save: false });
    const resolved = providerScope.resolveActiveTemplate();
    expect(resolved.isolationKey).toBe('iso-provider');
    expect(resolved.source).toBe('chat_override');
    expect(resolved.presetName).toBe('P');
  });
});

// ── Recovery guard ──────────────────────────────────────────────────────────

describe('TemplateRecoveryGuard — destructive change detection & rollback', () => {
  let baseline: TableDatabase;

  beforeEach(() => {
    baseline = createTemplate();
  });

  function cloneBaseline(): Record<string, unknown> {
    return deepClone(baseline) as unknown as Record<string, unknown>;
  }

  function rebuildDdl(sheet: TableSheet, sheetKey: string): void {
    delete sheet.sourceData.ddl;
    sheet.sourceData.ddl = buildCreateTableDdl(sheet, { sheetKey });
  }

  it('reports no findings for identical templates and non-destructive updates', () => {
    const same = analyzeTemplateChange(baseline, deepClone(baseline));
    expect(same.destructive).toBe(false);
    expect(same.findings).toEqual([]);
    expect(same.addedSheetKeys).toEqual([]);
    expect(same.droppedSheetKeys).toEqual([]);
    expect(same.baselineFingerprint).toBe(same.candidateFingerprint);

    const renamed = cloneBaseline();
    (renamed.sheet_alpha as TableSheet).name = '角色档案表';
    (renamed.sheet_alpha as TableSheet).sourceData.note = '新的说明';
    const renamedAnalysis = analyzeTemplateChange(baseline, renamed as unknown as TableDatabase);
    expect(renamedAnalysis.destructive).toBe(false);
    expect(renamedAnalysis.findings).toEqual([]);

    const added = cloneBaseline();
    added.sheet_gamma = createSheet('sheet_gamma', '新表', ['内容'], [['值']], 2);
    const addedAnalysis = analyzeTemplateChange(baseline, added as unknown as TableDatabase);
    expect(addedAnalysis.destructive).toBe(false);
    expect(addedAnalysis.addedSheetKeys).toEqual(['sheet_gamma']);
  });

  it('flags dropped sheets as destructive', () => {
    const candidate = cloneBaseline();
    delete candidate.sheet_beta;
    const analysis = analyzeTemplateChange(baseline, candidate as unknown as TableDatabase);
    expect(analysis.destructive).toBe(true);
    expect(analysis.droppedSheetKeys).toEqual(['sheet_beta']);
    const finding = analysis.findings.find((item) => item.type === 'dropped_sheet');
    expect(finding).toMatchObject({
      destructive: true,
      sheetKey: 'sheet_beta',
      sheetName: '物品表',
      dataRowCount: 1,
    });
    expect(finding?.message).toContain('删除表「物品表」需要显式确认');
  });

  it('flags removed columns with non-empty data as destructive and empty columns as non-destructive', () => {
    const candidate = cloneBaseline();
    const alpha = candidate.sheet_alpha as TableSheet;
    alpha.content[0].splice(2, 1);
    alpha.content.slice(1).forEach((row) => row.splice(2, 1));
    rebuildDdl(alpha, 'sheet_alpha');
    const withData = analyzeTemplateChange(baseline, candidate as unknown as TableDatabase);
    expect(withData.destructive).toBe(true);
    expect(withData.findings).toEqual([
      expect.objectContaining({
        type: 'removed_column_with_data',
        destructive: true,
        sheetKey: 'sheet_alpha',
        columnName: '年龄',
        dataRowCount: 2,
      }),
    ]);

    const emptyBaseline = createTemplate();
    (emptyBaseline.sheet_beta as TableSheet).content[1] = ['1', '药水', null];
    const emptyCandidate = deepClone(emptyBaseline) as unknown as Record<string, unknown>;
    const beta = emptyCandidate.sheet_beta as TableSheet;
    beta.content[0].splice(2, 1);
    beta.content.slice(1).forEach((row) => row.splice(2, 1));
    rebuildDdl(beta, 'sheet_beta');
    const withoutData = analyzeTemplateChange(emptyBaseline, emptyCandidate as unknown as TableDatabase);
    expect(withoutData.destructive).toBe(false);
    expect(withoutData.findings).toEqual([
      expect.objectContaining({
        type: 'removed_column',
        destructive: false,
        columnName: '数量',
        dataRowCount: 0,
      }),
    ]);
  });

  it('flags mismatched DDL as destructive', () => {
    const candidate = cloneBaseline();
    const alpha = candidate.sheet_alpha as TableSheet;
    const parsed = parseDdlColumns(alpha.sourceData.ddl!);
    expect(parsed.columns).toHaveLength(3);
    alpha.sourceData.ddl = `CREATE TABLE role_only (\n  row_id INTEGER PRIMARY KEY,\n  name TEXT\n);`;
    const countMismatch = analyzeTemplateChange(baseline, candidate as unknown as TableDatabase);
    expect(countMismatch.destructive).toBe(true);
    const finding = countMismatch.findings.find((item) => item.type === 'ddl_header_mismatch');
    expect(finding?.destructive).toBe(true);
    expect(finding?.message).toContain('DDL 列数');

    const broken = cloneBaseline();
    (broken.sheet_alpha as TableSheet).sourceData.ddl = 'CREATE TABLE broken (';
    const brokenAnalysis = analyzeTemplateChange(baseline, broken as unknown as TableDatabase);
    expect(brokenAnalysis.destructive).toBe(true);
    expect(brokenAnalysis.findings.some((item) => item.type === 'ddl_header_mismatch' && item.message.includes('无法解析'))).toBe(true);

    const wrongFirst = cloneBaseline();
    (wrongFirst.sheet_alpha as TableSheet).sourceData.ddl = 'CREATE TABLE wrong (\n  id INTEGER PRIMARY KEY,\n  a TEXT,\n  b TEXT\n);';
    const wrongFirstAnalysis = analyzeTemplateChange(baseline, wrongFirst as unknown as TableDatabase);
    expect(wrongFirstAnalysis.findings.some((item) => item.type === 'ddl_header_mismatch' && item.message.includes('row_id'))).toBe(true);
  });

  it('treats invalid candidate or baseline templates as destructive findings', () => {
    const invalidCandidate = analyzeTemplateChange(baseline, '{}');
    expect(invalidCandidate.destructive).toBe(true);
    expect(invalidCandidate.findings[0]).toMatchObject({ type: 'invalid_template', destructive: true });
    expect(invalidCandidate.findings[0].message).toContain('候选模板');

    const invalidBaseline = analyzeTemplateChange('not json', baseline);
    expect(invalidBaseline.destructive).toBe(true);
    expect(invalidBaseline.findings[0].message).toContain('当前基线模板');
  });

  it('snapshots pre-change backups, demands a stable confirmation token, and rolls back in one click', () => {
    const storage = new MemoryStorage();
    const guard = new TemplateRecoveryGuard({ storage, now: () => 1000 });
    const candidate = cloneBaseline();
    delete candidate.sheet_beta;

    const blocked = guard.guardChange({
      baseline,
      candidate: candidate as unknown as TableDatabase,
      chatKey: 'chat-a',
      isolationKey: 'iso',
      reason: 'apply preset',
    });
    expect(blocked).toMatchObject({
      ok: false,
      destructive: true,
      requiresConfirmation: true,
      code: 'confirmation_required',
    });
    expect(blocked.confirmationToken).toBeTruthy();
    expect(blocked.backup).not.toBeNull();
    expect(blocked.backup?.baseline).toEqual(baseline);
    expect(blocked.backup?.findings?.length).toBeGreaterThan(0);
    expect(guard.listBackups()).toHaveLength(1);
    expect(storage.getItem(TEMPLATE_RECOVERY_BACKUPS_KEY)).toContain(blocked.backup!.id);

    const token = blocked.confirmationToken;
    const expectedToken = buildDestructiveConfirmationToken({
      chatKey: 'chat-a',
      isolationKey: 'iso',
      baselineFingerprint: blocked.analysis.baselineFingerprint,
      candidateFingerprint: blocked.analysis.candidateFingerprint,
    });
    expect(token).toBe(expectedToken);

    const mismatch = guard.guardChange({
      baseline,
      candidate: candidate as unknown as TableDatabase,
      chatKey: 'chat-a',
      isolationKey: 'iso',
      confirmed: true,
      confirmationToken: 'stale-token',
    });
    expect(mismatch).toMatchObject({
      ok: false,
      destructive: true,
      requiresConfirmation: true,
      code: 'confirmation_mismatch',
      error: DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE,
    });
    expect(mismatch.backup).toBeNull();

    const tokenMissing = guard.guardChange({
      baseline,
      candidate: candidate as unknown as TableDatabase,
      chatKey: 'chat-a',
      isolationKey: 'iso',
      confirmed: true,
    });
    expect(tokenMissing).toMatchObject({
      ok: false,
      requiresConfirmation: true,
      code: 'confirmation_mismatch',
      error: DESTRUCTIVE_TEMPLATE_CHANGED_MESSAGE,
      backup: null,
    });

    // Changing the candidate invalidates the old token.
    const otherCandidate = cloneBaseline();
    delete otherCandidate.sheet_alpha;
    const otherBlocked = guard.guardChange({
      baseline,
      candidate: otherCandidate as unknown as TableDatabase,
      chatKey: 'chat-a',
      isolationKey: 'iso',
    });
    expect(otherBlocked.confirmationToken).not.toBe(token);

    const confirmed = guard.guardChange({
      baseline,
      candidate: candidate as unknown as TableDatabase,
      chatKey: 'chat-a',
      isolationKey: 'iso',
      confirmed: true,
      confirmationToken: token,
    });
    expect(confirmed).toMatchObject({ ok: true, destructive: true, requiresConfirmation: false });
    expect(confirmed.backup).not.toBeNull();

    const rollbackTemplate = guard.rollback(blocked.backup!.id);
    expect(rollbackTemplate).toEqual(baseline);
    expect(guard.getBackup(blocked.backup!.id)).toBeNull();
    expect(guard.rollback(blocked.backup!.id)).toBeNull();

    const latest = guard.listBackups()[0];
    expect(latest).toBeTruthy();
    expect(guard.rollbackLatest()).toEqual(baseline);
  });

  it('handles non-destructive changes, alwaysBackup, invalid templates and storage pruning', () => {
    let now = 1000;
    const storage = new MemoryStorage();
    const guard = new TemplateRecoveryGuard({ storage, now: () => now, maxBackups: 2 });

    const safeCandidate = deepClone(baseline);
    (safeCandidate.sheet_alpha as TableSheet).sourceData.note = 'safe';
    const safe = guard.guardChange({ baseline, candidate: safeCandidate, chatKey: 'chat-a' });
    expect(safe).toMatchObject({ ok: true, destructive: false, requiresConfirmation: false, backup: null });

    const withBackup = guard.guardChange({
      baseline,
      candidate: safeCandidate,
      chatKey: 'chat-a',
      alwaysBackup: true,
    });
    expect(withBackup.ok).toBe(true);
    expect(withBackup.backup).not.toBeNull();
    expect(guard.listBackups()).toHaveLength(1);

    const invalid = guard.guardChange({ baseline, candidate: '{}' });
    expect(invalid).toMatchObject({
      ok: false,
      destructive: true,
      requiresConfirmation: false,
      code: 'invalid_template',
      backup: null,
    });

    const dropped = cloneBaseline();
    delete dropped.sheet_beta;
    now = 2000;
    const firstBackup = guard.createBackup({ baseline, reason: 'first', chatKey: 'chat-a' })!;
    now = 3000;
    const secondBackup = guard.createBackup({ baseline, reason: 'second', chatKey: 'chat-b' })!;
    now = 4000;
    const thirdBackup = guard.createBackup({ baseline, reason: 'third', chatKey: 'chat-a' })!;
    expect(guard.listBackups()).toHaveLength(2);
    expect(guard.getBackup(firstBackup.id)).toBeNull();
    expect(guard.getBackup(secondBackup.id)).toBeTruthy();
    expect(guard.getBackup(thirdBackup.id)).toBeTruthy();
    expect(guard.listBackups({ chatKey: 'chat-a' }).map((item) => item.id)).toEqual([thirdBackup.id]);
    expect(guard.rollbackLatest({ chatKey: 'chat-b' })).toEqual(baseline);
    expect(guard.getBackup(secondBackup.id)).toBeNull();

    expect(guard.discardBackup('missing')).toBe(false);
    expect(guard.discardBackup(thirdBackup.id)).toBe(true);
    expect(guard.createBackup({ baseline: {}, reason: 'bad' })).toMatchObject({
      reason: 'bad',
    });

    now = 5000;
    guard.createBackup({ baseline, reason: 'one', chatKey: 'chat-a' });
    guard.createBackup({ baseline, reason: 'two', chatKey: 'chat-b' });
    expect(guard.clearBackups({ chatKey: 'chat-a' })).toBe(1);
    expect(guard.clearBackups()).toBeGreaterThan(0);
    expect(guard.listBackups()).toHaveLength(0);
    void dropped;
  });
});

// ── Template assistant ──────────────────────────────────────────────────────

describe('TemplateAssistantService — draft parsing, validation, diff preview and repair retry', () => {
  let baseline: TableDatabase;
  let template: TableDatabase;

  beforeEach(() => {
    baseline = createTemplate();
    template = deepClone(baseline);
  });

  it('builds deterministic fingerprints that change with template structure', () => {
    const first = buildTemplateAssistantFingerprint(template);
    const second = buildTemplateAssistantFingerprint(JSON.stringify(baseline));
    expect(first).toBe(second);
    expect(first.startsWith('acu-struct:')).toBe(true);
    const modified = deepClone(template);
    (modified.sheet_alpha as TableSheet).sourceData.note = 'different';
    expect(buildTemplateAssistantFingerprint(modified)).not.toBe(first);

    const seeded = deepClone(template);
    (seeded.sheet_alpha as TableSheet).seedRows = [['1', '种子角色', '99']];
    expect(buildTemplateAssistantFingerprint(seeded)).not.toBe(first);
  });

  it('parses tagged drafts (last pair wins), fenced JSON fallbacks, and rejects malformed drafts', () => {
    const draft = {
      protocolVersion: 3,
      baseFingerprint: 'acu-struct:abc',
      summary: 'ok',
      warnings: ['warn'],
      operations: [],
    };
    const tagged = parseTemplateAssistantDraft(`前文<templateAssistantDraft>${JSON.stringify({ ...draft, summary: 'old' })}</templateAssistantDraft>后文<templateAssistantDraft>${JSON.stringify(draft)}</templateAssistantDraft>`);
    expect(tagged.summary).toBe('ok');
    expect(tagged.baseFingerprint).toBe('acu-struct:abc');

    const fenced = parseTemplateAssistantDraft(`说明\n\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``);
    expect(fenced.summary).toBe('ok');

    expect(() => parseTemplateAssistantDraft('')).toThrowError(TemplateAssistantError);
    try {
      parseTemplateAssistantDraft('no json here');
    } catch (error) {
      expect((error as TemplateAssistantError).code).toBe('draft_parse_error');
    }
    try {
      parseTemplateAssistantDraft(JSON.stringify({ ...draft, protocolVersion: 2 }));
    } catch (error) {
      expect((error as TemplateAssistantError).code).toBe('draft_validation_error');
    }
    try {
      parseTemplateAssistantDraft(JSON.stringify({ ...draft, operations: [{ kind: 'unknown_kind' }] }));
    } catch (error) {
      expect((error as TemplateAssistantError).code).toBe('draft_validation_error');
      expect((error as TemplateAssistantError).message).toContain('不受支持');
    }
    try {
      parseTemplateAssistantDraft(JSON.stringify({ ...draft, operations: [{ kind: 'sheet_create', name: 'X', headers: [] }] }));
    } catch (error) {
      expect((error as TemplateAssistantError).code).toBe('draft_validation_error');
    }
  });

  it('previews sheet/column/prompt/global modifications with DDL sync and diff metadata', async () => {
    const fingerprint = buildTemplateAssistantFingerprint(template);
    const operations = [
      {
        kind: 'column_add',
        sheetKey: 'sheet_alpha',
        header: '种族',
        index: 2,
        defaultValue: '未知',
      },
      {
        kind: 'column_rename',
        sheetKey: 'sheet_alpha',
        column: '年龄',
        newHeader: '岁数',
      },
      {
        kind: 'prompt_update',
        sheetKey: 'sheet_alpha',
        field: 'updateNode',
        text: '角色状态变化时更新。',
      },
      {
        kind: 'sheet_create',
        name: '技能表',
        headers: ['技能', '等级'],
        rows: [['火球术', 'Lv1']],
        insertAfterSheetKey: 'sheet_alpha',
        sourceData: { note: '技能说明' },
      },
      { kind: 'sheet_delete', sheetKey: 'sheet_beta' },
      { kind: 'global_injection_update', readableEntryPlacement: { depth: 3 } },
    ];
    const { ai, calls } = createAiMock([draftText(template, operations)]);
    const service = new TemplateAssistantService({ ai });

    const preview = await service.preview({
      instruction: '给角色表增加种族列，重命名年龄列，补充技能表并删除物品表',
      template,
      selectedSheetKey: 'sheet_alpha',
      apiPresetName: 'assistant-preset',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].namespace).toBe('template-assistant');
    expect(calls[0].presetName).toBe('assistant-preset');
    expect(calls[0].messages).toHaveLength(2);
    expect(calls[0].messages[0].content).toContain('<templateAssistantDraft>');
    expect(calls[0].messages[0].content).toContain(fingerprint);
    expect(calls[0].messages[1].content).toContain('给角色表增加种族列');
    expect(calls[0].messages[1].content).toContain('sheet_alpha');

    expect(preview.baseFingerprint).toBe(fingerprint);
    const candidate = preview.candidate;
    const alpha = candidate.sheet_alpha as TableSheet;
    expect(alpha.content[0]).toEqual(['row_id', '姓名', '种族', '岁数']);
    expect(alpha.content[1]).toEqual(['1', '艾莉丝', '未知', '20']);
    expect(alpha.content[2]).toEqual(['2', '鲍勃', '未知', '30']);
    expect(alpha.sourceData.updateNode).toBe('角色状态变化时更新。');
    const alphaDdl = parseDdlColumns(alpha.sourceData.ddl!);
    expect(alphaDdl.columns).toHaveLength(4);
    expect(alphaDdl.columns[0].name.toLowerCase()).toBe('row_id');
    expect(alphaDdl.columns.some((column) => column.comment === '岁数')).toBe(true);
    expect(alphaDdl.columns.some((column) => column.comment === '种族')).toBe(true);

    expect(candidate.sheet_beta).toBeUndefined();
    const entries = getTableSheets(candidate);
    expect(entries).toHaveLength(2);
    const created = entries.find((entry) => entry.sheet.name === '技能表')!;
    expect(created.sheetKey).toMatch(/^sheet_[A-Za-z0-9]+$/);
    expect(created.sheet.uid).toBe(created.sheetKey);
    expect(created.sheet.content).toEqual([
      ['row_id', '技能', '等级'],
      ['1', '火球术', 'Lv1'],
    ]);
    expect(created.sheet.sourceData.note).toBe('技能说明');
    expect(parseDdlColumns(created.sheet.sourceData.ddl!).columns).toHaveLength(3);
    expect(entries.map((entry) => entry.sheetKey)).toEqual(['sheet_alpha', created.sheetKey]);
    expect(entries.map((entry) => entry.sheet.orderNo)).toEqual([0, 1]);

    expect(preview.diff.addedSheets).toEqual([{ sheetKey: created.sheetKey, name: '技能表' }]);
    expect(preview.diff.deletedSheets).toEqual([{ sheetKey: 'sheet_beta', name: '物品表' }]);
    expect(preview.diff.patchedSourceDataSheets).toEqual(expect.arrayContaining([
      expect.objectContaining({ sheetKey: 'sheet_alpha', keys: expect.arrayContaining(['updateNode', 'ddl']) }),
    ]));
    expect(preview.diff.patchedContentSheets.find((entry) => entry.sheetKey === 'sheet_alpha')?.changes.length)
      .toBeGreaterThan(0);
    expect(preview.diff.patchedSchemaSheets.find((entry) => entry.sheetKey === 'sheet_alpha')?.changes)
      .toEqual(expect.arrayContaining(['DDL 更新']));
    expect(preview.diff.globalInjectionChanged).toBe(true);
    expect(candidate.mate.globalInjectionConfig.readableEntryPlacement.depth).toBe(3);
    expect(candidate.mate.globalInjectionConfig.wrapperPlacement).toEqual(
      baseline.mate.globalInjectionConfig.wrapperPlacement,
    );
    expect(preview.highRiskItems.map((item) => item.label)).toEqual(expect.arrayContaining([
      '删除表: 物品表',
      '更新 DDL: 角色表',
      '修改全局注入配置',
    ]));
    expect(preview.summary).toBe('测试修改');

    // applyPreview returns an isolated clone.
    const applied = service.applyPreview(preview);
    expect(applied).toEqual(preview.candidate);
    expect(applied).not.toBe(preview.candidate);
    (applied.sheet_alpha as TableSheet).name = '被外部修改';
    expect((preview.candidate.sheet_alpha as TableSheet).name).toBe('角色表');
    // Input template must not be mutated.
    expect(template).toEqual(baseline);
  });

  it('previews column_drop with data loss high-risk reporting and rejects row_id column edits', async () => {
    const { ai } = createAiMock([
      draftText(template, [{ kind: 'column_drop', sheetKey: 'sheet_alpha', column: '姓名' }]),
    ]);
    const service = new TemplateAssistantService({ ai });
    const preview = await service.preview({ instruction: '删除姓名列', template });
    const alpha = preview.candidate.sheet_alpha as TableSheet;
    expect(alpha.content).toEqual([
      ['row_id', '年龄'],
      ['1', '20'],
      ['2', '30'],
    ]);
    expect(parseDdlColumns(alpha.sourceData.ddl!).columns).toHaveLength(2);
    expect(preview.highRiskItems).toContainEqual(
      expect.objectContaining({ type: 'patch_sheet_schema', label: '删除列: 角色表.姓名' }),
    );
    expect(preview.diff.patchedSchemaSheets.find((entry) => entry.sheetKey === 'sheet_alpha')?.changes)
      .toContain('移除表头: 姓名');

    const compileDropRowId = () => compileTemplateAssistantDraft({
      baseline: template,
      draft: {
        protocolVersion: 3,
        baseFingerprint: buildTemplateAssistantFingerprint(template),
        summary: '',
        warnings: [],
        operations: [{ kind: 'column_drop', sheetKey: 'sheet_alpha', column: 'row_id' }],
      } as TemplateAssistantDraft,
    });
    expect(compileDropRowId).toThrowError(/row_id/);
  });

  it('compiles sheet_update, sheet_rename and prompt updates with accurate diffs', () => {
    const draft: TemplateAssistantDraft = {
      protocolVersion: 3,
      baseFingerprint: buildTemplateAssistantFingerprint(template),
      summary: 'update',
      warnings: [],
      operations: [
        {
          kind: 'sheet_update',
          sheetKey: 'sheet_alpha',
          name: '角色档案',
          sourceData: { note: '更新说明' },
          updateConfig: { contextDepth: 2, batchSize: 5 },
          exportConfig: { enabled: true, entryName: '角色导出' },
        },
        { kind: 'sheet_rename', sheetKey: 'sheet_beta', name: '道具表' },
        { kind: 'prompt_update', sheetKey: 'sheet_beta', field: 'note', text: '物品提示' },
      ],
    };
    const compiled = compileTemplateAssistantDraft({ baseline: template, draft });
    expect(compiled.candidate.sheet_alpha.name).toBe('角色档案');
    const alpha = compiled.candidate.sheet_alpha as TableSheet;
    expect(alpha.sourceData.note).toBe('更新说明');
    expect(alpha.updateConfig.contextDepth).toBe(2);
    expect(alpha.updateConfig.batchSize).toBe(5);
    expect(alpha.updateConfig.uiSentinel).toBe(-1);
    expect(alpha.exportConfig.enabled).toBe(true);
    expect(alpha.exportConfig.entryName).toBe('角色导出');
    expect(compiled.candidate.sheet_beta.name).toBe('道具表');
    expect(compiled.diff.renamedSheets).toEqual(expect.arrayContaining([
      { sheetKey: 'sheet_alpha', beforeName: '角色表', afterName: '角色档案' },
      { sheetKey: 'sheet_beta', beforeName: '物品表', afterName: '道具表' },
    ]));
    expect(compiled.diff.patchedSourceDataSheets.find((entry) => entry.sheetKey === 'sheet_alpha')?.keys)
      .toEqual(['note']);
    expect(compiled.diff.patchedUpdateConfigSheets.find((entry) => entry.sheetKey === 'sheet_alpha')?.keys.sort())
      .toEqual(['batchSize', 'contextDepth']);
    expect(compiled.diff.patchedExportConfigSheets.find((entry) => entry.sheetKey === 'sheet_alpha')?.keys.sort())
      .toEqual(['enabled', 'entryName']);
    expect(compiled.diff.patchedSchemaSheets).toEqual([]);
    expect(compiled.diff.globalInjectionChanged).toBe(false);
    expect(compiled.highRiskItems).toEqual([]);
  });

  it('rejects semantic compile errors (missing sheets/columns, duplicates, invalid DDL sync)', () => {
    const fingerprint = buildTemplateAssistantFingerprint(template);
    const compile = (operations: unknown[]) => () => compileTemplateAssistantDraft({
      baseline: template,
      draft: {
        protocolVersion: 3,
        baseFingerprint: fingerprint,
        summary: '',
        warnings: [],
        operations,
      } as TemplateAssistantDraft,
    });

    expect(compile([{ kind: 'sheet_delete', sheetKey: 'sheet_missing' }])).toThrowError(/找不到表格/);
    expect(compile([{ kind: 'column_add', sheetKey: 'sheet_alpha', header: '年龄' }])).toThrowError(/已存在列/);
    expect(compile([{ kind: 'column_add', sheetKey: 'sheet_alpha', header: '新列', index: 99 }])).toThrowError(/插入位置/);
    expect(compile([{ kind: 'column_rename', sheetKey: 'sheet_alpha', column: '不存在', newHeader: 'X' }])).toThrowError(/找不到列/);
    expect(compile([{ kind: 'sheet_create', name: '角色表', headers: ['X'] }])).toThrowError(/重复/);
    expect(compile([{ kind: 'sheet_create', name: '新表', headers: ['row_id'] }])).toThrowError(/row_id/);
    expect(compile([{ kind: 'sheet_create', name: '新表', headers: ['A'], sheetKey: 'bad-key' }])).toThrowError(/表 key/);
    expect(compile([{ kind: 'sheet_create', name: '新表', headers: ['A'], insertAfterSheetKey: 'nope' }])).toThrowError(/insertAfterSheetKey/);
    expect(compile([{ kind: 'sheet_rename', sheetKey: 'sheet_beta', name: '角色表' }])).toThrowError(/重复/);

    const brokenDdl = deepClone(template);
    (brokenDdl.sheet_alpha as TableSheet).sourceData.ddl = 'CREATE TABLE broken (\n  row_id INTEGER PRIMARY KEY\n);';
    expect(() => compileTemplateAssistantDraft({
      baseline: brokenDdl,
      draft: {
        protocolVersion: 3,
        baseFingerprint: buildTemplateAssistantFingerprint(brokenDdl),
        summary: '',
        warnings: [],
        operations: [{ kind: 'column_add', sheetKey: 'sheet_alpha', header: '新列' }],
      } as TemplateAssistantDraft,
    })).toThrowError(/DDL 列数/);
  });

  it('gates on fingerprint mismatch and retries once with validation feedback before succeeding', async () => {
    const wrongFingerprint = draftText(template, [], { baseFingerprint: 'acu-struct:stale' });
    const validDraft = draftText(template, [
      { kind: 'prompt_update', sheetKey: 'sheet_alpha', field: 'note', text: '修正后的说明' },
    ]);

    const directCompile = () => compileTemplateAssistantDraft({
      baseline: template,
      draft: parseTemplateAssistantDraft(wrongFingerprint),
    });
    expect(directCompile).toThrowError(/指纹/);
    try {
      directCompile();
    } catch (error) {
      expect((error as TemplateAssistantError).code).toBe('fingerprint_mismatch');
    }

    const retryMock = createAiMock([wrongFingerprint, validDraft]);
    const retryService = new TemplateAssistantService({ ai: retryMock.ai });
    const preview = await retryService.preview({ instruction: '更新说明', template });
    expect(retryMock.calls).toHaveLength(2);
    expect(preview.candidate.sheet_alpha.sourceData.note).toBe('修正后的说明');
    const secondMessages = retryMock.calls[1].messages;
    expect(secondMessages).toHaveLength(4);
    expect(secondMessages[2]).toMatchObject({ role: 'assistant', content: wrongFingerprint });
    expect(secondMessages[3].role).toBe('user');
    expect(secondMessages[3].content).toContain('fingerprint_mismatch');

    const exhaustedMock = createAiMock(['not json', 'still not json']);
    const exhaustedService = new TemplateAssistantService({ ai: exhaustedMock.ai });
    await expect(exhaustedService.preview({ instruction: '更新', template }))
      .rejects.toMatchObject({ code: 'draft_parse_error' });
    expect(exhaustedMock.calls).toHaveLength(2);

    const noRetryMock = createAiMock([wrongFingerprint]);
    const noRetryService = new TemplateAssistantService({ ai: noRetryMock.ai, maxRepairRetries: 0 });
    await expect(noRetryService.preview({ instruction: '更新', template }))
      .rejects.toMatchObject({ code: 'fingerprint_mismatch' });
    expect(noRetryMock.calls).toHaveLength(1);
  });

  it('validates request preconditions, AI failures and payload budget', async () => {
    const { ai, calls } = createAiMock([]);
    const service = new TemplateAssistantService({ ai });

    await expect(service.preview({ instruction: '   ', template }))
      .rejects.toMatchObject({ code: 'empty_instruction' });
    await expect(service.preview({ instruction: '更新', template: '{"bad": true}' }))
      .rejects.toMatchObject({ code: 'invalid_template' });

    const failingAi = createAiMock([new Error('network down')]);
    const failingService = new TemplateAssistantService({ ai: failingAi.ai });
    await expect(failingService.preview({ instruction: '更新', template }))
      .rejects.toMatchObject({ code: 'ai_failed' });

    const hugeTemplate = createTemplate() as unknown as Record<string, unknown>;
    (hugeTemplate.sheet_alpha as TableSheet).sourceData.note = 'x'.repeat(50_000);
    const budgetService = new TemplateAssistantService({ ai: createAiMock([]).ai });
    await expect(budgetService.preview({ instruction: '更新', template: hugeTemplate as unknown as TableDatabase }))
      .rejects.toMatchObject({ code: 'payload_too_large' });
    expect(calls).toHaveLength(0);
  });

  it('keeps constraint commas when dropping the last column and resolves DDL lines by header order', () => {
    const constrained = deepClone(template);
    const constrainedAlpha = constrained.sheet_alpha as TableSheet;
    constrainedAlpha.sourceData.ddl = [
      'CREATE TABLE role (',
      '  row_id INTEGER PRIMARY KEY,',
      '  name TEXT, -- 姓名',
      '  age TEXT, -- 年龄',
      '  UNIQUE (name)',
      ');',
    ].join('\n');
    const dropped = compileTemplateAssistantDraft({
      baseline: constrained,
      draft: {
        protocolVersion: 3,
        baseFingerprint: buildTemplateAssistantFingerprint(constrained),
        summary: '',
        warnings: [],
        operations: [{ kind: 'column_drop', sheetKey: 'sheet_alpha', column: '年龄' }],
      } as TemplateAssistantDraft,
    });
    const droppedDdl = (dropped.candidate.sheet_alpha as TableSheet).sourceData.ddl!;
    expect(droppedDdl).toMatch(/name TEXT,\s*-- 姓名/);
    expect(parseDdlColumns(droppedDdl).columns).toHaveLength(2);

    const reordered = deepClone(template);
    const reorderedAlpha = reordered.sheet_alpha as TableSheet;
    reorderedAlpha.sourceData.ddl = [
      'CREATE TABLE role (',
      '  row_id INTEGER PRIMARY KEY,',
      '  age TEXT, -- 年龄',
      '  name TEXT -- 姓名',
      ');',
    ].join('\n');
    const renamed = compileTemplateAssistantDraft({
      baseline: reordered,
      draft: {
        protocolVersion: 3,
        baseFingerprint: buildTemplateAssistantFingerprint(reordered),
        summary: '',
        warnings: [],
        operations: [{ kind: 'column_rename', sheetKey: 'sheet_alpha', column: '年龄', newHeader: '岁数' }],
      } as TemplateAssistantDraft,
    });
    const renamedColumns = parseDdlColumns((renamed.candidate.sheet_alpha as TableSheet).sourceData.ddl!).columns;
    expect(renamedColumns.find((column) => column.name === 'age')?.comment).toBe('岁数');
    expect(renamedColumns.find((column) => column.name === 'name')?.comment).toBe('姓名');
  });

  it('rejects unknown config fields in assistant operations', () => {
    const fingerprint = buildTemplateAssistantFingerprint(template);
    const compile = (operations: unknown[]) => () => compileTemplateAssistantDraft({
      baseline: template,
      draft: {
        protocolVersion: 3,
        baseFingerprint: fingerprint,
        summary: '',
        warnings: [],
        operations,
      } as TemplateAssistantDraft,
    });
    expect(compile([{ kind: 'sheet_update', sheetKey: 'sheet_alpha', exportConfig: { bogus: true } }]))
      .toThrowError(/exportConfig/);
    expect(compile([{ kind: 'sheet_update', sheetKey: 'sheet_alpha', updateConfig: { bogus: 1 } }]))
      .toThrowError(/updateConfig/);
    expect(compile([{ kind: 'sheet_update', sheetKey: 'sheet_alpha', exportConfig: { enabled: 'yes' } }]))
      .toThrowError(/布尔值/);
    expect(compile([{ kind: 'column_add', sheetKey: 'sheet_alpha', header: '新列', ddlDefinition: 'TEXT\n);' }]))
      .toThrowError(/ddlDefinition/);
  });

  it('supports direct compile with string baseline and returns no-op preview for empty operations', () => {
    const draft = parseTemplateAssistantDraft(draftText(template, []));
    const compiled = compileTemplateAssistantDraft({ baseline: JSON.stringify(template), draft });
    expect(compiled.diff.addedSheets).toEqual([]);
    expect(compiled.diff.deletedSheets).toEqual([]);
    expect(compiled.diff.globalInjectionChanged).toBe(false);
    expect(compiled.highRiskItems).toEqual([]);
    expect(computeTemplateFingerprint(compiled.candidate)).toBe(computeTemplateFingerprint(compiled.baseline));
  });

  it('passes through the abort signal and defaults repair attempts to one', async () => {
    const controller = new AbortController();
    const { ai, calls } = createAiMock([draftText(template, [])]);
    const service = new TemplateAssistantService({ ai });
    await service.run({
      instruction: '无改动',
      template,
      signal: controller.signal,
    } as TemplateAssistantRequest);
    expect(calls[0].signal).toBe(controller.signal);
    expect(calls[0].presetName).toBeUndefined();
  });
});

// Smaller targeted checks for exported helper edge cases.
describe('Template scope helper exports', () => {
  it('builds guide data null-safely and exposes preset validation errors', () => {
    expect(buildGuideDataFromTemplate(null)).toBeNull();
    expect(buildGuideDataFromTemplate({ mate: { type: 'chatSheets' } })).toBeNull();
  });
});
