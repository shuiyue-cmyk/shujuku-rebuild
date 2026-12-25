/**
 * Golden fixtures representing realistic pre-rewrite UnbirthDB user data.
 * Every fixture is recursively `Object.freeze`d to guarantee zero input mutation.
 */

import type { ChatMessageRecord } from '@core/contracts';

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    deepFreeze(record[key]);
  }
  return Object.freeze(value);
}

// ─── Settings Fixtures ──────────────────────────────────────────────────────

export const GOLDEN_MULTI_PROFILE_SETTINGS_NAMESPACE = deepFreeze<Record<string, unknown>>({
  shujuku_v120_globalMeta_v1: JSON.stringify({
    version: 1,
    activeIsolationCode: '仙侠主线',
    isolationCodeList: ['仙侠主线', 'novel A', '仙侠主线', '  ', '赛博分支'],
    migratedLegacySingleStore: true,
    summaryVectorIndexModeGlobal: true,
    plotEnabledGlobal: true,
    vectorMemoryConfigGlobal: {
      provider: 'openai',
      endpoint: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      dimension: 1536,
    },
    customGlobalFlag: 'preserved-value',
  }),
  shujuku_v120_profile_v1____default____settings: JSON.stringify({
    autoUpdateThreshold: 2,
    apiPresets: [
      { id: 'preset_default', name: '主力预设', model: 'gpt-4.1', temperature: 0.7 },
    ],
    decisionRecall: { enabled: true, topK: 6, threshold: 0.65 },
    supportAssistant: { enabled: true, prompt: 'Keep lore consistent.' },
    scopeGuard: { blockGlobalWriteInChat: true, strictIsolation: true },
    contentReplaceRules: [{ from: '旧称', to: '新称', regex: false }],
    continuationSettings: { enabled: true, minChars: 200 },
    developerOptions: { debugLog: true, showPerfBadge: false },
  }),
  shujuku_v120_profile_v1____default____template: JSON.stringify({
    mate: { type: 'chatSheets', version: 2 },
    sheet_default: { uid: 'sheet_default', name: '默认角色表', content: [[null, '名称']] },
  }),
  // URI-encoded CJK slot
  [`shujuku_v120_profile_v1__${encodeURIComponent('仙侠主线')}__settings`]: JSON.stringify(
    JSON.stringify({
      // Intentionally double-encoded JSON string!
      autoUpdateThreshold: 3,
      apiPresets: [
        { id: 'preset_xianxia', name: '修仙专用', model: 'claude-sonnet-4', temperature: 0.5 },
      ],
      plotPresets: [{ id: 'plot_1', name: '飞升线', enabled: true }],
      vectorConfig: { enabled: true, backend: 'st-files' },
    }),
  ),
  [`shujuku_v120_profile_v1__${encodeURIComponent('仙侠主线')}__template`]: '{"mate":{"type":"chatSheets","version":2}}',
  // URI-encoded space slot
  [`shujuku_v120_profile_v1__${encodeURIComponent('novel A')}__settings`]: {
    // Plain object (not stringified)
    autoUpdateThreshold: 1,
    plotSettings: { enabled: false, customNote: 'embedded plot settings' },
    apiPresets: [{ id: 'preset_a', name: 'Novel A Preset' }],
  },
  // Extra unlisted profile discovered purely by namespace scan
  [`shujuku_v120_profile_v1__${encodeURIComponent('隐藏分支')}__settings`]: JSON.stringify({
    secretBranchFlag: true,
  }),
  // Corrupt JSON slot (must emit warning, never throw)
  [`shujuku_v120_profile_v1__${encodeURIComponent('赛博分支')}__settings`]: '{broken json!!!',
  shujuku_v120_plotSettings: JSON.stringify({
    enabled: true,
    prompts: [{ role: 'system', content: 'Advance the plot smoothly.' }],
  }),
  shujuku_v120_templatePresets_v1: JSON.stringify({
    defaultPresetName: '默认模板',
    presets: {
      默认模板: { templateStr: '{"mate":{"type":"chatSheets","version":2}}' },
    },
  }),
});

export const GOLDEN_SINGLE_STORE_SETTINGS_NAMESPACE = deepFreeze<Record<string, unknown>>({
  shujuku_v120_allSettings_v2: JSON.stringify({
    apiPresets: [{ id: 'legacy_1', name: '旧单库预设', model: 'gpt-4o' }],
    decisionRecallEnabled: true,
    scopeGuardEnabled: true,
  }),
  shujuku_v120_customTemplate: JSON.stringify({
    mate: { type: 'chatSheets', version: 1 },
    sheet_legacy: { uid: 'sheet_legacy', name: '旧表', content: [[null, '标题']] },
  }),
  shujuku_v120_plotSettings: {
    enabled: true,
    maxTokens: 1200,
  },
});

// ─── Era 1 Chat Fixture (Legacy Flat Fields) ────────────────────────────────

export const GOLDEN_ERA1_CHAT = deepFreeze<ChatMessageRecord[]>([
  {
    name: 'System',
    is_user: false,
    mes: 'Opening',
    TavernDB_ACU_TableHeaderGuide: {
      tags: {
        '': {
          updatedAt: 1700000001000,
          headers: [
            { uid: 'sheet_chars', name: '角色表', headers: [null, '姓名', '境界'], orderNo: 0 },
            { uid: 'sheet_summary', name: '纪要表', headers: [null, '事件', '地点'], orderNo: 1 },
          ],
        },
      },
    },
  },
  {
    name: 'AI',
    is_user: false,
    mes: 'Floor 1',
    TavernDB_ACU_Data: {
      mate: { type: 'chatSheets', version: 1 },
      sheet_chars: {
        uid: 'sheet_chars',
        name: '角色表',
        orderNo: 0,
        content: [
          [null, '姓名', '境界'],
          ['1', '林风', '筑基'],
        ],
      },
    },
    TavernDB_ACU_SummaryData: {
      sheet_summary: {
        uid: 'sheet_summary',
        name: '纪要表',
        orderNo: 1,
        content: [
          [null, '事件', '地点'],
          ['1', '入门考核', '青云峰'],
        ],
      },
    },
  },
  {
    name: 'AI',
    is_user: false,
    mes: 'Floor 2 (different identity — must not pollute default slot)',
    TavernDB_ACU_Identity: 'alt_branch',
    TavernDB_ACU_Data: {
      sheet_chars: {
        uid: 'sheet_chars',
        name: '角色表',
        orderNo: 0,
        content: [
          [null, '姓名', '境界'],
          ['1', '魔修林风', '元婴'],
        ],
      },
    },
  },
  {
    name: 'AI',
    is_user: false,
    mes: 'Floor 3 (default slot independent override)',
    TavernDB_ACU_IndependentData: {
      sheet_chars: {
        uid: 'sheet_chars',
        name: '角色表',
        orderNo: 0,
        content: [
          [null, '姓名', '境界'],
          ['1', '林风', '金丹'],
          ['2', '苏璃', '筑基'],
        ],
      },
    },
  },
]);

// ─── Era 2 Chat Fixture (`TavernDB_ACU_IsolatedData` V1 + incrementalData) ───

export const GOLDEN_ERA2_CHAT = deepFreeze<ChatMessageRecord[]>([
  {
    name: 'System',
    is_user: false,
    mes: 'Era 2 Start',
    TavernDB_ACU_ScopedConfig: {
      version: 1,
      plot: {
        '': { enabled: true, presetName: '主线剧情' },
        branch_b: { enabled: false },
      },
      template: {
        '': { mode: 'chat_override', presetName: '仙侠模板' },
      },
    },
    TavernDB_ACU_InternalSheetGuide: {
      version: 2,
      tags: {
        '': {
          updatedAt: 1700000100000,
          templateScopeMode: 'chat_override',
          data: {
            mate: { type: 'chatSheets', version: 2 },
            sheet_items: {
              uid: 'sheet_items',
              name: '背包表',
              orderNo: 0,
              content: [[null, '物品名', '数量']],
              seedRows: [['seed_1', '青铜古剑', '1']],
              sourceData: { note: '记录角色随身物品' },
            },
            sheet_quests: {
              uid: 'sheet_quests',
              name: '任务表',
              orderNo: 1,
              content: [[null, '任务名', '状态']],
              _seedRows: [['seed_q1', '寻找残卷', '进行中']],
            },
          },
        },
      },
    },
  },
  {
    name: 'AI',
    is_user: false,
    mes: 'Floor 1 checkpoint (JSON-stringified IsolatedData)',
    TavernDB_ACU_IsolatedData: JSON.stringify({
      '': {
        _acu_storage_mode: 'checkpoint',
        modifiedKeys: ['sheet_items', 'sheet_quests'],
        updateGroupKeys: [],
        independentData: {
          mate: { type: 'chatSheets', version: 2 },
          sheet_items: {
            uid: 'sheet_items',
            name: '背包表',
            orderNo: 0,
            content: [
              [null, '物品名', '数量'],
              ['1', '青铜古剑', '1'],
              ['2', '回气丹', '5'],
            ],
          },
          sheet_quests: {
            uid: 'sheet_quests',
            name: '任务表',
            orderNo: 1,
            content: [
              [null, '任务名', '状态'],
              ['1', '寻找残卷', '进行中'],
            ],
          },
        },
      },
      branch_b: {
        _acu_storage_mode: 'checkpoint',
        modifiedKeys: ['sheet_items'],
        updateGroupKeys: [],
        independentData: {
          sheet_items: {
            uid: 'sheet_items',
            name: '背包表',
            orderNo: 0,
            content: [
              [null, '物品名', '数量'],
              ['1', '激光手枪', '1'],
            ],
          },
        },
      },
    }),
  },
  {
    name: 'AI',
    is_user: false,
    mes: 'Floor 2 incremental delta + stale sheet filtered by modifiedKeys',
    TavernDB_ACU_IsolatedData: {
      '': {
        _acu_storage_mode: 'delta',
        modifiedKeys: ['sheet_quests'],
        updateGroupKeys: [],
        independentData: {
          // Stale sheet_items NOT in modifiedKeys — must NOT overwrite floor 1
          sheet_items: {
            uid: 'sheet_items',
            name: '背包表-旧副本',
            orderNo: 0,
            content: [[null, '物品名', '数量'], ['1', '不应覆盖', '999']],
          },
        },
        incrementalData: {
          sheet_items: {
            sheetUid: 'sheet_items',
            rowDeltas: [
              { row_id: '2', op: 'upsert', cells: ['2', '回气丹', '3'] },
              { row_id: '3', op: 'upsert', cells: ['3', '灵石', '100'] },
            ],
          },
          sheet_quests: {
            sheetUid: 'sheet_quests',
            metaChanged: { name: '主线任务表' },
            rowDeltas: [
              { row_id: '1', op: 'delete' },
              { row_id: '2', op: 'upsert', cells: ['2', '前往坊市', '已完成'] },
            ],
          },
        },
        summaryVectorIndexManifest: {
          sourceTableKey: 'sheet_quests',
          packRefs: [{ packHash: 'legacy_hash_1', path: 'vectors/legacy.pack', chunkCount: 4, byteLength: 1024 }],
        },
      },
    },
  },
]);

// ─── Era 3 Chat Fixture (`storageFrame` v2 + SQL replay + Transition + Mirror)

const BASE_HERO_DDL = `CREATE TABLE hero_stats ( -- 主角状态
  row_id INTEGER PRIMARY KEY, -- 行号
  name TEXT, -- 姓名
  hp INTEGER, -- 生命值
  role TEXT -- 职业
);`;

const BASE_LOG_DDL = `CREATE TABLE adventure_log ( -- 纪要表
  row_id INTEGER PRIMARY KEY, -- 行号
  title TEXT, -- 标题
  detail TEXT -- 详情
);`;

export const GOLDEN_ERA3_CHAT = deepFreeze<ChatMessageRecord[]>([
  {
    name: 'System',
    is_user: false,
    mes: 'Era 3 Start',
  },
  {
    name: 'AI',
    is_user: false,
    mes: 'Floor 1: V2 full checkpoint + summaryVectorIndexFrame',
    TavernDB_ACU_IsolatedData: {
      '': {
        independentData: {},
        modifiedKeys: [],
        updateGroupKeys: [],
        storageFrame: {
          version: 2,
          checkpoint: {
            kind: 'full',
            createdAt: 1700001000000,
            reason: 'init',
            data: {
              mate: { type: 'chatSheets', version: 2 },
              sheet_hero: {
                uid: 'sheet_hero',
                name: '主角状态',
                orderNo: 0,
                sourceData: {
                  note: '',
                  initNode: '',
                  deleteNode: '',
                  updateNode: '',
                  insertNode: '',
                  ddl: BASE_HERO_DDL,
                },
                content: [
                  ['row_id', '姓名', '生命值', '职业'],
                  ['1', '艾莉丝', 100, '法师'],
                  ['2', '凯恩', 150, '战士'],
                ],
                seedRows: [['seed_0', '预设角色', 80, '斥候']],
              },
              sheet_log: {
                uid: 'sheet_log',
                name: '纪要表',
                orderNo: 1,
                sourceData: {
                  note: '',
                  initNode: '',
                  deleteNode: '',
                  updateNode: '',
                  insertNode: '',
                  ddl: BASE_LOG_DDL,
                },
                content: [
                  ['row_id', '标题', '详情'],
                  ['1', '启程', '离开边境小镇'],
                ],
              },
            },
          },
          logEntries: [
            {
              seq: 1,
              entryId: 'e1',
              createdAt: 1700001001000,
              source: 'raw_sql_batch',
              targetMessageIndex: 1,
              aiFloor: 1,
              filledSheetKeys: ['sheet_hero'],
              changedSheetKeys: ['sheet_hero'],
              operations: [
                {
                  kind: 'sql_sheet_batch',
                  sheetKey: 'sheet_hero',
                  // Physical table name resolved from display name '主角状态' -> 'zhujuezhuangtai'
                  statements: [
                    'INSERT INTO zhujuezhuangtai (row_id, name, hp, role) VALUES (?, ?, ?, ?);',
                    'UPDATE zhujuezhuangtai SET hp = ? WHERE row_id = ?;',
                    'DELETE FROM zhujuezhuangtai WHERE row_id = ?;',
                  ],
                  params: [
                    [3, '米拉', 90, '牧师'],
                    [125, 1],
                    [2],
                  ],
                },
              ],
            },
          ],
          summaryVectorIndexFrame: {
            version: 3,
            sourceTableKey: 'sheet_log',
            checkpoint: {
              kind: 'vector_full',
              createdAt: 1700001000000,
              reason: 'initial',
              sourceTableKey: 'sheet_log',
              tableCheckpointFingerprint: 'fp_1',
              embedding: {
                endpointFingerprint: 'ep_abc',
                model: 'text-embedding-3-small',
                dimension: 1536,
                sourceTextVersion: 2,
              },
              rowCount: 1,
              vectorRevision: 'rev_001',
              manifestRef: {
                manifestHash: 'sha256_manifest_001',
                path: 'vectors/m_001.json',
                byteLength: 512,
              },
              packRefs: [
                {
                  packHash: 'sha256_pack_001',
                  path: 'vectors/p_001.pack',
                  chunkCount: 1,
                  byteLength: 6144,
                },
              ],
            },
            logEntries: [],
          },
        },
      },
    },
  },
  {
    name: 'AI',
    is_user: false,
    mes: 'Floor 2: row_upsert / row_delete / meta_update + perSheetCheckpoints + vector delta',
    TavernDB_ACU_IsolatedData: {
      '': {
        independentData: {},
        modifiedKeys: [],
        updateGroupKeys: [],
        storageFrame: {
          version: 2,
          perSheetCheckpoints: {
            sheet_inventory: {
              kind: 'sheet_full',
              createdAt: 1700001002000,
              reason: 'schema_change',
              sheetKey: 'sheet_inventory',
              data: {
                uid: 'sheet_inventory',
                name: '道具栏',
                orderNo: 2,
                content: [
                  ['row_id', '道具', '数量'],
                  ['1', '治疗药水', '4'],
                ],
              },
              timeline: {
                kind: 'sheet_introduction',
                activateAtMessageIndex: 2,
                afterSeq: 1,
              },
            },
          },
          logEntries: [
            {
              seq: 2,
              entryId: 'e2',
              createdAt: 1700001002000,
              source: 'manual_crud',
              targetMessageIndex: 2,
              aiFloor: 2,
              filledSheetKeys: ['sheet_log'],
              changedSheetKeys: ['sheet_log'],
              operations: [
                {
                  kind: 'row_upsert',
                  sheetKey: 'sheet_log',
                  rowId: '2',
                  cells: ['2', '迷雾森林', '遭遇哥布林斥候'],
                },
                {
                  kind: 'row_delete',
                  sheetKey: 'sheet_log',
                  rowId: '1',
                },
                {
                  kind: 'meta_update',
                  sheetKey: 'sheet_log',
                  meta: {
                    name: '冒险纪要表',
                    orderNo: 1,
                  },
                },
              ],
            },
          ],
          summaryVectorIndexFrame: {
            version: 3,
            sourceTableKey: 'sheet_log',
            logEntries: [
              {
                seq: 2,
                entryId: 've2',
                createdAt: 1700001002000,
                sourceTableEntry: { entryId: 'e2', commitRevision: null, messageIndex: 2 },
                embedding: {
                  endpointFingerprint: 'ep_abc',
                  model: 'text-embedding-3-small',
                  dimension: 1536,
                  sourceTextVersion: 2,
                },
                packRefs: [
                  {
                    packHash: 'sha256_pack_002',
                    path: 'vectors/p_002.pack',
                    chunkCount: 2,
                    byteLength: 12288,
                  },
                ],
                operations: [],
              },
            ],
          },
        },
      },
    },
  },
]);

export const GOLDEN_ERA3_TRANSITION_CHAT = deepFreeze<ChatMessageRecord[]>([
  {
    name: 'System',
    is_user: false,
    mes: 'Transition start',
  },
  {
    name: 'AI',
    is_user: false,
    mes: 'Floor 1 with both spv79 and newer compat transition checkpoints',
    TavernDB_ACU_IsolatedData: {
      '': {
        independentData: {},
        modifiedKeys: [],
        updateGroupKeys: [],
        spv79TransitionCheckpoint: {
          version: 1,
          kind: 'spv79_duplicate_row_id_transition',
          createdAt: 1700002000000,
          cutoff: { messageIndex: 1, seq: 1, operationIndex: 0 },
          data: {
            mate: { type: 'chatSheets', version: 2 },
            sheet_notes: {
              uid: 'sheet_notes',
              name: '笔记',
              orderNo: 0,
              content: [['row_id', '内容'], ['1', '旧 spv79 数据']],
            },
          },
        },
        compatTransitionCheckpoint: {
          version: 1,
          kind: 'compat_replay_transition',
          createdAt: 1700002001000,
          cutoff: { messageIndex: 1, seq: 2, operationIndex: 0 },
          tolerances: ['out_of_order_seq:1'],
          data: {
            mate: { type: 'chatSheets', version: 2 },
            sheet_notes: {
              uid: 'sheet_notes',
              name: '笔记',
              orderNo: 0,
              content: [['row_id', '内容'], ['1', '新 compat 过渡根']],
            },
          },
        },
        storageFrame: {
          version: 2,
          logEntries: [
            {
              seq: 2,
              entryId: 't_e2',
              createdAt: 1700002001000,
              source: 'manual_crud',
              targetMessageIndex: 1,
              aiFloor: 1,
              filledSheetKeys: ['sheet_notes'],
              changedSheetKeys: ['sheet_notes'],
              operations: [
                {
                  kind: 'row_upsert',
                  sheetKey: 'sheet_notes',
                  rowId: '1',
                  cells: ['1', '已吸收操作 — 不应覆盖过渡根'],
                },
                {
                  kind: 'row_upsert',
                  sheetKey: 'sheet_notes',
                  rowId: '2',
                  cells: ['2', 'cutoff 之后新增'],
                },
              ],
            },
          ],
        },
      },
    },
  },
]);
