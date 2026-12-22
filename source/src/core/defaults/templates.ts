/**
 * Built-in default table templates: 8 default sheets + `mate` metadata.
 *
 * Sheet keys, names, headers, prompts, configs and order numbers are persisted
 * template contracts ported verbatim from the legacy defaults. Authored DDL
 * keeps the strict constraints; assembled templates use legacy-relaxed DDL
 * (every non-`row_id` column becomes TEXT, constraints are dropped).
 */

import type {
  TableDatabase,
  TableMate,
  TableSheet,
} from '../types/table';
import { deepClone } from '../utils/json';

export type BuiltinTemplatePreset = 'game' | 'romance';

export interface BuiltinTemplatePresetInfo {
  id: BuiltinTemplatePreset;
  name: string;
  description: string;
  /** Preset returned by `createDefaultTemplate()` when no preset is given. */
  isDefault: boolean;
}

export const DEFAULT_MATE_CONFIG: TableMate = {
  type: 'chatSheets',
  version: 1,
  updateConfigUiSentinel: -1,
  globalInjectionConfig: {
    readableEntryPlacement: { position: 'before_char', depth: 2, order: 99981 },
    wrapperPlacement: { position: 'before_char', depth: 2, order: 99980 },
  },
};

// ── DDL relaxation (legacy default-template compatibility) ──────────────────

function isDefaultTableDdlClosingLine(line: string): boolean {
  return /^\)\s*;?\s*(?:--.*)?$/i.test(String(line || '').trim());
}

function relaxDefaultTableDdlLine(line: string): string | null {
  const trimmed = String(line || '').trim();
  if (!trimmed) return line;
  if (/^CREATE\s+TABLE\b/i.test(trimmed) || isDefaultTableDdlClosingLine(line)) return line;
  if (/^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(trimmed)) return null;

  const commentIndex = line.indexOf('--');
  const beforeComment = commentIndex >= 0 ? line.slice(0, commentIndex) : line;
  const comment = commentIndex >= 0 ? line.slice(commentIndex).trimEnd() : '';
  const comma = /,\s*$/.test(beforeComment) ? ',' : '';
  const columnMatch = beforeComment.trim().match(/^([^\s,()]+)/);
  if (!columnMatch) return line;

  const indentMatch = line.match(/^\s*/);
  const indent = indentMatch ? indentMatch[0] : '';
  const columnName = columnMatch[1];
  const suffix = comment ? `${comma ? ',' : ''} ${comment}` : comma;

  if (columnName.toLowerCase() === 'row_id') {
    return `${indent}row_id INTEGER PRIMARY KEY${suffix}`.trimEnd();
  }
  return `${indent}${columnName} TEXT${suffix}`.trimEnd();
}

function removeTrailingCommaFromDdlLine(line: string): string {
  return String(line || '').replace(/,(\s*(?:--.*)?)$/, '$1').trimEnd();
}

function removeTrailingCommaBeforeDdlClose(lines: string[]): string[] {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!isDefaultTableDdlClosingLine(lines[i])) continue;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (!String(lines[j] || '').trim()) continue;
      lines[j] = removeTrailingCommaFromDdlLine(lines[j]);
      break;
    }
  }
  return lines;
}

/**
 * Legacy default-template DDL relaxation: keeps `row_id INTEGER PRIMARY KEY`,
 * turns every other column into plain TEXT, drops table/column constraints and
 * line-trailing commas before the closing parenthesis.
 */
export function relaxDefaultTableDdl(ddl: string): string {
  if (typeof ddl !== 'string' || !ddl.trim()) return ddl;
  const relaxedLines: string[] = [];
  for (const line of ddl.split('\n')) {
    const relaxedLine = relaxDefaultTableDdlLine(line);
    if (relaxedLine !== null) relaxedLines.push(relaxedLine);
  }
  return removeTrailingCommaBeforeDdlClose(relaxedLines).join('\n');
}

// ── Authored default sheets (strict DDL) ────────────────────────────────────

const RAW_GAME_SHEETS: Readonly<Record<string, TableSheet>> = {
  sheet_dCudvUnH: {
    uid: 'sheet_dCudvUnH',
    name: '全局数据表',
    sourceData: {
      note: `记录当前主角所在地点及时间相关参数。此表有且仅有一行。
- 列1: 主角当前所在地点 - 主角当前所在的具体场景名称。
- 列2: 当前时间 - 游戏世界的当前时间。格式：“YYYY-MM-DD HH:MM”，初始化时如果剧情没有明确具体的日期和时间，则必须根据世界观和设定自行设定一个明确的日期时间。
- 列3: 上轮场景时间 - 上一轮交互结束时的时间。
- 列4: 经过的时间 - 根据当前与上轮时间计算得出的文本描述（如：“几分钟”）。`,
      initNode: '插入一条关于当前世界状态的记录。',
      deleteNode: '禁止删除。',
      updateNode: `当主角从当前所在区域离开时，更新所在地点。每轮必须更新时间。
SQL示例: UPDATE global_state SET current_location = '新地点', prev_scene_time = cur_time, cur_time = '2024-03-15 16:00', elapsed_time = '约1小时' WHERE row_id = 1;`,
      insertNode: '禁止操作。',
      ddl: `CREATE TABLE global_state ( -- 全局数据表
  row_id INTEGER PRIMARY KEY, -- 行号
  current_location TEXT NOT NULL, -- 主角当前所在地点
  cur_time TEXT NOT NULL CHECK(cur_time GLOB '????-??-?? ??:??'), -- 当前时间
  prev_scene_time TEXT CHECK(prev_scene_time IS NULL OR prev_scene_time GLOB '????-??-?? ??:??'), -- 上轮场景时间
  elapsed_time TEXT -- 经过的时间
);`
    },
    content: [
      ['row_id', '主角当前所在地点', '当前时间', '上轮场景时间', '经过的时间']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: '全局数据表',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '全局数据表-索引',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10010
      },
      fixedEntryPlacement: {
        position: 'before_char',
        depth: 2,
        order: 99981
      },
      fixedIndexPlacement: {
        position: 'before_char',
        depth: 2,
        order: 99980
      }
    },
    orderNo: 0
  },
  sheet_DpKcVGqg: {
    uid: 'sheet_DpKcVGqg',
    name: '主角信息表',
    sourceData: {
      note: `记录主角的核心身份信息。此表有且仅有一行。
- 列1: 人物名称 - 主角的名字。
- 列2: 性别/年龄 - 主角的生理性别和年龄。
- 列3: 外貌特征 - 对主角外貌的客观文字描写。
- 列4: 职业/身份 - 主角在社会中的主要角色。
- 列5: 过往经历 - 记录主角的背景故事和后续的关键经历，随剧情增量更新，不超过300字，超过时需压缩。
- 列6: 性格特点 - 对主角核心性格的概括。`,
      initNode: '游戏初始化时，插入主角的唯一条目。',
      deleteNode: '禁止删除。',
      updateNode: `'过往经历'列会根据剧情发展持续增量更新，当主角各项状态发生改变时更新。
SQL示例: UPDATE protagonist_info SET past_experience = '更新后的经历内容', occupation = '新职业' WHERE row_id = 1;`,
      insertNode: '禁止操作。',
      ddl: `CREATE TABLE protagonist_info ( -- 主角信息表
  row_id INTEGER PRIMARY KEY, -- 行号
  char_name TEXT NOT NULL, -- 人物名称
  gender_age TEXT, -- 性别/年龄
  appearance TEXT, -- 外貌特征
  occupation TEXT, -- 职业/身份
  past_experience TEXT, -- 过往经历
  personality TEXT -- 性格特点
);`
    },
    content: [
      ['row_id', '人物名称', '性别/年龄', '外貌特征', '职业/身份', '过往经历', '性格特点']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: '主角信息',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '主角信息-索引',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10010
      },
      fixedEntryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99990
      },
      fixedIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99991
      }
    },
    orderNo: 1
  },
  sheet_NcBlYRH5: {
    uid: 'sheet_NcBlYRH5',
    name: '重要角色表',
    sourceData: {
      note: `记录所有关键NPC的详细信息和动态状态。
- 列1: 姓名 - NPC的名字。
- 列2: 性别/年龄 - NPC的生理性别和年龄。
- 列3: 一句话介绍 – 用不超过15字概括角色身份背景，不含主观评价。
- 列4: 外貌特征 - 对NPC外貌和当前衣着的详细描述，对女性角色可包含身材描写；对男性角色无需描写。
- 列5: 持有的重要物品 - NPC拥有的关键重要物品列表，用分号分隔。
- 列6: 是否离场 - 判断该角色是否能直接与主角互动，填写“是”或“否”。
- 列7: 过往经历 - 记录角色背景与关键事件，随剧情增量更新，不超过300字，超过时需压缩。`,
      initNode: '游戏初始化时为当前在场的重要人物分别插入一个条目。',
      deleteNode: '禁止删除。',
      updateNode: `已有角色的状态、关系、想法或经历变化时更新；若角色死亡需在姓名旁标注（已死亡）。
SQL示例: UPDATE important_characters SET is_absent = '是', past_experience = '新增经历...' WHERE name = '角色名';`,
      insertNode: `剧情中有未记录的重要人物登场时添加。
SQL示例: INSERT INTO important_characters (name, gender_age, brief_intro, appearance, key_items, is_absent, past_experience) VALUES ('角色名', '女/20', '简介', '外貌描述', '物品', '否', '经历');`,
      ddl: `CREATE TABLE important_characters ( -- 重要角色表
  row_id INTEGER PRIMARY KEY, -- 行号
  name TEXT NOT NULL UNIQUE, -- 姓名
  gender_age TEXT, -- 性别/年龄
  brief_intro TEXT, -- 一句话介绍
  appearance TEXT, -- 外貌特征
  key_items TEXT, -- 持有的重要物品
  is_absent TEXT NOT NULL DEFAULT '否' CHECK(is_absent IN ('是', '否')), -- 是否离场
  past_experience TEXT -- 过往经历
);`
    },
    content: [
      ['row_id', '姓名', '性别/年龄', '一句话介绍', '外貌特征', '持有的重要物品', '是否离场', '过往经历']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: true,
      splitByRow: true,
      entryName: '重要人物表',
      entryType: 'keyword',
      keywords: '姓名',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: true,
      extraIndexEntryName: '重要人物表-索引',
      extraIndexColumns: ['姓名', '一句话介绍'],
      extraIndexColumnModes: {
        '姓名': 'both',
        '一句话介绍': 'index_only'
      },
      extraIndexInjectionTemplate: `以下为已经登场过的角色：
<已登场角色>
$1
</已登场角色>`,
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 10000,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 10000,
        order: 8000
      },
      fixedEntryPlacement: {
        position: 'at_depth_as_system',
        depth: 10000,
        order: 99983
      },
      fixedIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 10000,
        order: 99984
      }
    },
    orderNo: 2
  },
  sheet_lEARaBa8: {
    uid: 'sheet_lEARaBa8',
    name: '主角技能表',
    sourceData: {
      note: `记录主角获得的所有技能项目。
- 列1: 技能名称 - 技能的名称。
- 列2: 技能类型 - 技能的类别（如：“被动”、“主动”）。
- 列3: 等级/阶段 - 技能的当前等级或阶段。
- 列4: 效果描述 - 技能在当前等级下的具体效果。`,
      initNode: '游戏初始化时，根据设定为主角添加初始技能。',
      deleteNode: `技能因剧情被剥夺或替换时删除。
SQL示例: DELETE FROM protagonist_skills WHERE skill_name = '被剥夺的技能';`,
      updateNode: `已有技能被升级时更新其等级/阶段和效果描述。
SQL示例: UPDATE protagonist_skills SET skill_level = 'Lv.3', effect_desc = '新效果描述' WHERE skill_name = '火球术';`,
      insertNode: `主角获得新的技能时添加。
SQL示例: INSERT INTO protagonist_skills (skill_name, skill_type, skill_level, effect_desc) VALUES ('新技能', '主动', 'Lv.1', '效果描述');`,
      ddl: `CREATE TABLE protagonist_skills ( -- 主角技能表
  row_id INTEGER PRIMARY KEY, -- 行号
  skill_name TEXT NOT NULL UNIQUE, -- 技能名称
  skill_type TEXT NOT NULL CHECK(skill_type IN ('被动', '主动')), -- 技能类型
  skill_level TEXT, -- 等级/阶段
  effect_desc TEXT -- 效果描述
);`
    },
    content: [
      ['row_id', '技能名称', '技能类型', '等级/阶段', '效果描述']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: '主角技能表',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '主角技能表-索引',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10010
      },
      fixedEntryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99990
      },
      fixedIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99991
      }
    },
    orderNo: 3
  },
  sheet_in05z9vz: {
    uid: 'sheet_in05z9vz',
    name: '背包物品表',
    sourceData: {
      note: `记录主角拥有的所有物品、装备。
- 列1: 物品名称 - 物品的名称。
- 列2: 数量 - 拥有的数量。
- 列3: 描述/效果 - 物品的功能或背景描述。
- 列4: 类别 - 物品的类别（如：“武器”、“消耗品”、“杂物”）。`,
      initNode: '游戏初始化时，根据剧情与设定添加主角的初始携带物品。',
      deleteNode: `物品被完全消耗、丢弃或摧毁时删除。
SQL示例: DELETE FROM inventory WHERE item_name = '已消耗物品';
SQL示例(批量): DELETE FROM inventory WHERE quantity <= 0;`,
      updateNode: `获得已有的物品，使其数量增加时更新，已有物品状态变化时更新。
SQL示例: UPDATE inventory SET quantity = quantity + 3 WHERE item_name = '治疗药水';
SQL示例(多列): UPDATE inventory SET quantity = quantity - 1, description = '已损坏' WHERE item_name = '铁剑';`,
      insertNode: `主角获得背包中没有的全新物品时添加。
SQL示例: INSERT INTO inventory (item_name, quantity, description, category) VALUES ('新物品', 1, '物品描述', '杂物');`,
      ddl: `CREATE TABLE inventory ( -- 背包物品表
  row_id INTEGER PRIMARY KEY, -- 行号
  item_name TEXT NOT NULL UNIQUE, -- 物品名称
  quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity > 0), -- 数量
  description TEXT, -- 描述/效果
  category TEXT -- 类别
);`
    },
    content: [
      ['row_id', '物品名称', '数量', '描述/效果', '类别']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: '背包物品表',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '背包物品表-索引',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10010
      },
      fixedEntryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99990
      },
      fixedIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99991
      }
    },
    orderNo: 4
  },
  sheet_etak47Ve: {
    uid: 'sheet_etak47Ve',
    name: '任务与事件表',
    sourceData: {
      note: `记录所有当前正在进行的任务。
- 列1: 任务名称 - 任务的标题。
- 列2: 任务类型 - “主线任务”或“支线任务”。
- 列3: 发布者 - 发布该任务的角色或势力。
- 列4: 详细描述 - 任务的目标和要求。
- 列5: 当前进度 - 对任务完成度的简要描述。
- 列6: 任务时限 - 完成任务的剩余时间。
- 列7: 奖励 - 完成任务可获得的奖励。
- 列8: 惩罚 - 任务失败的后果。`,
      initNode: '游戏初始化时，根据剧情与设定添加一条主线剧情。',
      deleteNode: `任务完成、失败或过期时删除。
SQL示例: DELETE FROM quests_events WHERE quest_name = '已完成的任务';`,
      updateNode: `任务取得关键进展时进行更新。
SQL示例: UPDATE quests_events SET current_progress = '已完成第一阶段', time_limit = '剩余3天' WHERE quest_name = '拯救公主';`,
      insertNode: `主角接取或触发新的主线或支线任务时添加。
SQL示例: INSERT INTO quests_events (quest_name, quest_type, issuer, detail_desc, current_progress, time_limit, reward, penalty) VALUES ('新任务', '支线任务', '村长', '任务描述', '刚接取', '7天', '金币100', '声望降低');`,
      ddl: `CREATE TABLE quests_events ( -- 任务与事件表
  row_id INTEGER PRIMARY KEY, -- 行号
  quest_name TEXT NOT NULL UNIQUE, -- 任务名称
  quest_type TEXT NOT NULL CHECK(quest_type IN ('主线任务', '支线任务')), -- 任务类型
  issuer TEXT, -- 发布者
  detail_desc TEXT, -- 详细描述
  current_progress TEXT, -- 当前进度
  time_limit TEXT, -- 任务时限
  reward TEXT, -- 奖励
  penalty TEXT -- 惩罚
);`
    },
    content: [
      ['row_id', '任务名称', '任务类型', '发布者', '详细描述', '当前进度', '任务时限', '奖励', '惩罚']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: '任务与事件表',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '任务与事件表-索引',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10010
      },
      fixedEntryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99990
      },
      fixedIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99991
      }
    },
    orderNo: 5
  },
  sheet_3NoMc1wI: {
    uid: 'sheet_3NoMc1wI',
    name: '纪要表',
    sourceData: {
      note: `轮次日志，每轮交互后必须立即插入一条新记录。
- 列1: 时间跨度 - 本轮事件发生的精确时间范围。
- 列2: 地点 - 本轮事件发生的地点，从大到小描述。
- 列3: 纪要 - 以第三方视角客观记录本轮事件，不得加入推测、情绪化语言、负面解读或主观判断。内容必须基于正文明确发生的事实，不得补充未出现的情节，不少于300字，结尾部分禁止进行总结或者升华。
- 列4: 概要 - 30字以内，一句话概括纪要内容。
- 列5: 编码索引 - 格式为 AMXXXX，XXXX从0001递增。
`,
      initNode: '故事初始化时，插入一条新记录用于记录初始化剧情。',
      deleteNode: '禁止删除。',
      updateNode: '禁止操作。',
      insertNode: `每轮交互结束后插入一条新记录。
时间跨度格式必须为 YYYY-MM-DD HH:MM ~ YYYY-MM-DD HH:MM。
SQL示例: INSERT INTO chronicle (time_span, location, chronicle_text, summary, code_index) VALUES ('2024-03-15 14:00 ~ 2024-03-15 15:00', '王城·中央广场', '本轮纪要内容...', '一句话概括', 'AM0002');`,
      ddl: `CREATE TABLE chronicle ( -- 纪要表
  row_id INTEGER PRIMARY KEY, -- 行号
  time_span TEXT NOT NULL CHECK(time_span GLOB '????-??-?? ??:?? ~ ????-??-?? ??:??'), -- 时间跨度
  location TEXT NOT NULL, -- 地点
  chronicle_text TEXT NOT NULL, -- 纪要
  summary TEXT, -- 概览
  code_index TEXT NOT NULL UNIQUE CHECK(code_index GLOB 'AM[0-9][0-9][0-9][0-9]') -- 编码索引
);`
    },
    content: [
      ['row_id', '时间跨度', '地点', '纪要', '概览', '编码索引']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: true,
      splitByRow: true,
      entryName: '纪要',
      entryType: 'keyword',
      keywords: '编码索引',
      preventRecursion: true,
      injectionTemplate: `<记忆回溯>
$1
</记忆回溯>`,
      extraIndexEnabled: true,
      extraIndexEntryName: '纪要索引',
      extraIndexColumns: ['概览', '编码索引'],
      extraIndexColumnModes: {
        '概览': 'index_only',
        '编码索引': 'both'
      },
      extraIndexInjectionTemplate: `<已发生的事件概览>
$1
</已发生的事件概览>`,
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 999,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 1000,
        order: 10010
      },
      fixedEntryPlacement: {
        position: 'at_depth_as_system',
        depth: 9999,
        order: 99987
      },
      fixedIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 9999,
        order: 99988
      }
    },
    orderNo: 6
  },
  sheet_OptionsNew: {
    uid: 'sheet_OptionsNew',
    name: '选项表',
    sourceData: {
      note: `记录每轮主角可以进行的动作选项。此表有且仅有一行。
- 列1: 选项一 – 以第三人称描述主角可采取的合理行动，偏向策略或推进剧情。
- 列2: 选项二 – 以第三人称描述主角可采取的中立行动，不偏向任何立场。
- 列3: 选项三 – 以第三人称描述主角可采取的善意行动，体现帮助、保护或安抚。
- 列4: 选项四 – 以第三人称描述主角可采取的 NSFW 相关行动，但必须符合剧情逻辑，不得代替主角说话。
所有选项必须使用第三人称（如“主角尝试…”，“主角决定…”），不得代替主角发言；必须紧扣当前剧情；四个选项需风格明确、互不重复。`,
      initNode: '游戏初始化时，生成四个初始选项。',
      deleteNode: '禁止删除。',
      updateNode: `每轮交互后必须更新此表，根据当前剧情生成新的四个选项覆盖原有内容。
SQL示例: UPDATE options SET option_1 = '新选项一', option_2 = '新选项二', option_3 = '新选项三', option_4 = '新选项四' WHERE row_id = 1;`,
      insertNode: '禁止操作。',
      ddl: `CREATE TABLE options ( -- 选项表
  row_id INTEGER PRIMARY KEY, -- 行号
  option_1 TEXT NOT NULL, -- 选项一
  option_2 TEXT NOT NULL, -- 选项二
  option_3 TEXT NOT NULL, -- 选项三
  option_4 TEXT NOT NULL -- 选项四
);`
    },
    content: [
      ['row_id', '选项一', '选项二', '选项三', '选项四']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: '选项表',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '选项表-索引',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10010
      },
      fixedEntryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99990
      },
      fixedIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99991
      },
      injectIntoWorldbook: false
    },
    orderNo: 7
  }
};

// Legacy romance overrides keep their own historical keys; they are applied by
// sheet display name to the default sheets while reusing uid/orderNo.
const RAW_ROMANCE_SHEET_OVERRIDES: Readonly<Record<string, TableSheet>> = {
  sheet_global_data: {
    uid: 'sheet_global_data',
    name: '全局数据表',
    sourceData: {
      note: `记录当前主角所在地点及时间相关参数。此表有且仅有一行。

【列定义】
- 列1: 全局状态 story_state
- 列2: 当前详细地点 current_location
- 列3: 当前次要地区 current_minor_region
- 列4: 当前主要地区 current_major_region
- 列5: 上轮场景时间 prev_scene_time（初始化时为NULL）
- 列6: 经过的时间 elapsed_time
- 列7: 当前时间 cur_time

【强制约束】
全局状态为固定字符串\`全局状态\`，标题性质。

地点层级从小到大：详细地点 < 次要地区 < 主要地区。
每个字段只写本级名称，不拼上级前缀。
√ 当前详细地点填 “御苑”
× 当前详细地点填 “东京-新宿区-御苑”

时间格式：
prev_scene_time / cur_time: YYYY-MM-DD HH:MM
elapsed_time: {数值}{单位}，多单位用空格连。
单位集合：[纪元,千年,百年,年,月,周,天,小时,分]
示例："3小时20分" | "2天" | "3年6月"

时间计算公式：cur_time = prev_scene_time + elapsed_time
- 初始化时prev_scene_time为NULL，cur_time直接填写初始时间，无需计算
- 每轮推进时，将上一轮的cur_time赋值给prev_scene_time，然后填写本次的elapsed_time，最后计算得到新的cur_time`,
      initNode: `故事初始化时，插入唯一条目，记录用户开局初始时间与初始地点。禁止直接照搬示例中的地点和日期。

SQL示例: INSERT INTO global_state (story_state, current_location, current_minor_region, current_major_region, prev_scene_time, elapsed_time, cur_time)
VALUES ('全局状态', '御苑', '新宿区', '东京都', NULL, '0分', '2026-02-03 09:00');`,
      deleteNode: '禁止。',
      updateNode: `每轮推进时更新 prev_scene_time、elapsed_time 和 cur_time；若地点变动则同步更新三级地点字段。

【更新约束】
除初始化时 prev_scene_time 可为 NULL 外，其余字段均不可写 NULL 或空串。

【更新SQL示例（同日+跨日+位置变动综合覆盖）】
SQL示例(同日推进): UPDATE global_state SET prev_scene_time = '2026-02-03 09:00', elapsed_time = '3小时', cur_time = '2026-02-03 12:00' WHERE row_id = 1;

SQL示例(跨日推进): UPDATE global_state SET prev_scene_time = '2026-02-03 23:55', elapsed_time = '20分', cur_time = '2026-02-04 00:15' WHERE row_id = 1;

SQL示例(含位置变动): UPDATE global_state SET current_location = '新宿车站', current_minor_region = '新宿区', current_major_region = '东京都', prev_scene_time = '2026-02-03 12:00', elapsed_time = '30分', cur_time = '2026-02-03 12:30' WHERE row_id = 1;`,
      insertNode: '禁止。',
      ddl: `CREATE TABLE global_state ( -- 全局数据表
  row_id INTEGER PRIMARY KEY, -- 行号
  story_state TEXT NOT NULL CHECK(story_state = '全局状态'), -- 全局状态
  current_location TEXT NOT NULL, -- 当前详细地点
  current_minor_region TEXT NOT NULL, -- 当前次要地区
  current_major_region TEXT NOT NULL, -- 当前主要地区
  prev_scene_time TEXT CHECK(prev_scene_time IS NULL OR prev_scene_time GLOB '????-??-?? ??:??'), -- 上轮场景时间
  elapsed_time TEXT NOT NULL, -- 经过的时间
  cur_time TEXT NOT NULL CHECK(cur_time GLOB '????-??-?? ??:??') -- 当前时间
);`
    },
    content: [
      ['row_id', '全局状态', '当前详细地点', '当前次要地区', '当前主要地区', '上轮场景时间', '经过的时间', '当前时间']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: '全局数据表',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '全局数据表-索引',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10010
      },
      fixedEntryPlacement: {
        position: 'before_character_definition',
        depth: 2,
        order: 99981
      },
      fixedIndexPlacement: {
        position: 'before_character_definition',
        depth: 2,
        order: 99982
      }
    },
    orderNo: 0
  },
  sheet_protagonist: {
    uid: 'sheet_protagonist',
    name: '主角信息表',
    sourceData: {
      note: `记录主角的核心身份信息。此表有且仅有一行。

【列定义】
- 列1: 姓名 name
- 列2: 性别 gender
- 列3: 年龄 age
- 列4: 外貌特征 appearance（含日常穿衣风格，写出整体印象，避免罗列数据）
- 列5: 身份 identity_text（逗号分隔）
- 列6: 近况 current_condition
- 列7: 所在地点 location_name
- 列8: 随身财物 belongings（可NULL）

【强制约束】
1. 所在地点只写地点名不带层级前缀。位置变化时同步更新。

2. 近况用一句话描述主角当前的身体感觉、情绪状态或心头惦记的事。
正常时期填"一切如常"，有异常时直接写具体感受，不用标签堆叠。
√ 昨晚没睡好，脑子有点沉
√ 刚从雨里跑回来，衣服还湿着

3. 随身财物只写当前身上带着的有意义物品，不写游戏化资源。
√ 钱包里夹着第一次看电影的票根
√ 口袋里剩两颗橘子糖`,
      initNode: '故事初始化时，插入主角的唯一条目。',
      deleteNode: '禁止。',
      updateNode: `已存在的这一行，字段值变化时更新：年龄、外貌、身份、近况、所在地点、随身财物。

【更新SQL示例（近况+位置变化）】
更新SQL示例(近况变化): UPDATE protagonist_info SET current_condition = '疲劳，左膝擦伤', location_name = '御苑' WHERE row_id = 1;

更新SQL示例(随身财物变化): UPDATE protagonist_info SET belongings = '钱包里夹着第一次看电影的票根，口袋里剩两颗橘子糖' WHERE row_id = 1;`,
      insertNode: '禁止。',
      ddl: `CREATE TABLE protagonist_info ( -- 主角信息
  row_id INTEGER PRIMARY KEY CHECK(row_id = 1), -- 行号，仅允许为 1
  name TEXT NOT NULL, -- 姓名
  gender TEXT NOT NULL, -- 性别
  age INTEGER CHECK(age IS NULL OR age >= 0), -- 年龄
  appearance TEXT NOT NULL, -- 外貌特征
  identity_text TEXT NOT NULL, -- 身份
  current_condition TEXT NOT NULL DEFAULT '一切如常', -- 近况
  location_name TEXT NOT NULL, -- 所在地点
  belongings TEXT -- 随身财物
);`
    },
    content: [
      ['row_id', '姓名', '性别', '年龄', '外貌特征', '身份', '近况', '所在地点', '随身财物']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: false,
      splitByRow: false,
      entryName: '主角信息',
      entryType: 'constant',
      keywords: '',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: false,
      extraIndexEntryName: '主角信息-索引',
      extraIndexColumns: [],
      extraIndexColumnModes: {},
      extraIndexInjectionTemplate: '',
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 10010
      },
      fixedEntryPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99990
      },
      fixedIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 2,
        order: 99991
      }
    },
    orderNo: 2
  },
  sheet_important_non_romance: {
    uid: 'sheet_important_non_romance',
    name: '重要角色表',
    sourceData: {
      note: `记录所有对当前剧情产生作用的重要角色。

【列定义】
- 列1: 姓名 name（全表唯一）
- 列2: 性别 gender
- 列3: 年龄 age
- 列4: 一句话介绍 brief_intro
- 列5: 外貌特征 appearance
- 列6: 穿着打扮 outfit_text
- 列7: 所在地点 location_name
- 列8: 在场状态 presence_status（在场/离场）
- 列9: 人际关系 relation_text
- 列10: 过往经历 past_experience
- 列11: 交互选项 interaction_options

【强制约束】
brief_intro仅允许客观事实类内容，严禁出现任何性格标签概述，如"开朗""冷漠""温柔"等；客观内容范畴包括但不限于：角色核心身份、与剧情强相关的客观行为、与关键人物的客观关联、非性格类核心特征。
√ 经营城南杂货铺 / 曾救过主角的性命 / 艾莉丝的亲生兄长
× 性格孤僻的杂货铺老板 / 温柔且救过主角 / 偏执的艾莉丝兄长

outfit_text仅写外在可见的服饰、饰品、妆容、持握物等可视元素，禁止写固有的长相特征、气质、气场等非视觉内容。
√ 深灰立领风衣配黑皮手套 / 左手无名指戴着一枚银色蛇纹戒
× 散发出高贵的气场、看起来像个军人

interaction_options必须同时遵循下述要求
1.不使用第一人称"我"
2.动作发起方为主角，接收方为角色
3.必须是具体、有代入感的实际行动，避免干瘪的单词
√ 向他打听失踪案线索 / 假装偶遇并搭话套取信息 / 故意打翻水杯制造冲突
× 交谈 / 打听

【relation_text 格式规则】（强制）
1. 格式必须是：角色名:关系描述
   - 必须显式写出"角色名:"前缀，禁止省略角色名直接写关系内容。
   - 同一角色有多个关系标签/描述时，标签之间用英文逗号 , 分隔。
   - 不同角色之间用英文分号 ; 分隔。
   - 关系描述去除人称，使用简短陈述。
2. 主要记录该角色与主角及其他重要角色之间的客观关联，至少包含与主角的关系。
   √ 主角:曾帮其修过自行车,旧识
   √ 主角:认识;艾莉丝:室友兼闺蜜
   √ 主角:校长身份,从未直接交谈;艾莉丝:监护人
   × 曾帮主角修过自行车                    ← 缺少角色名前缀
   × 主角:认识;室友兼闺蜜                  ← 第二段缺少角色名
   × 主角:旧识,艾莉丝:室友                 ← 不同角色错用逗号
   × 主角:曾帮其修过自行车;旧识            ← 同一角色多标签错用分号`,
      initNode: `故事开始时为当前已知的重要角色分别插入条目。

【格式约束】
relation_text 必须写"角色名:关系描述"；同一角色多项描述用英文逗号 , 分隔；不同角色之间用英文分号 ; 分隔。

SQL示例: INSERT INTO important_non_romance (name, gender, age, brief_intro, appearance, outfit_text, location_name, presence_status, relation_text, past_experience, interaction_options) VALUES ('校长', '男', 60, '学院校长', '白发，手持手杖，目光深邃', '深灰立领风衣配黑皮手套', '校长室', '离场', '主角:曾帮其修过自行车,旧识;艾莉丝:监护人', '据说知晓学院的许多秘密，很少露面。', '向他打听失踪案线索');`,
      deleteNode: `默认禁止删除。已出场但暂时无剧情、暂时离场、关系状态变化、身份变化的角色，都必须保留在本表，只更新 presence_status、relation_text、past_experience、interaction_options 等字段。仅当角色明确永久离开当前剧情，且后续不再需要追踪时，才允许删除。
SQL示例(永久离开且不再追踪):DELETE FROM important_non_romance WHERE name = '艾莉丝';`,
      updateNode: `已存在的重要角色，字段变化时更新。

【格式约束】
relation_text 必须写"角色名:关系描述"；同一角色多项描述用英文逗号 , 分隔；不同角色之间用英文分号 ; 分隔。

SQL示例(普通字段更新): UPDATE important_non_romance SET presence_status = '离场', interaction_options = '向他打听失踪案线索' WHERE name = '校长';
SQL示例(单角色多描述): UPDATE important_non_romance SET relation_text = '主角:曾帮其修过自行车,近期开始留意主角动向' WHERE name = '校长';
SQL示例(多角色关系): UPDATE important_non_romance SET relation_text = '主角:旧识,旧情人;艾莉丝:监护人;神田:旧部下' WHERE name = '校长';`,
      insertNode: `新重要角色登场时新增。

【格式约束】
relation_text 必须写"角色名:关系描述"；同一角色多项描述用英文逗号 , 分隔；不同角色之间用英文分号 ; 分隔。至少包含与主角的关系。

SQL示例: INSERT INTO important_non_romance (name, gender, age, brief_intro, appearance, outfit_text, location_name, presence_status, relation_text, past_experience, interaction_options) VALUES ('黑市商人', '男', 45, '经营城南杂货铺', '左眼带有刀疤', '深灰立领风衣配黑皮手套', '城南杂货铺', '在场', '主角:曾救过其性命,长期供货人', '长期在地下黑市进行交易。', '假装偶遇并搭话套取信息');`,
      ddl: `CREATE TABLE important_non_romance ( -- 重要角色表
  row_id INTEGER PRIMARY KEY, -- 行号
  name TEXT NOT NULL UNIQUE, -- 姓名
  gender TEXT, -- 性别
  age INTEGER CHECK(age IS NULL OR age >= 0), -- 年龄
  brief_intro TEXT NOT NULL, -- 一句话介绍
  appearance TEXT, -- 外貌特征
  outfit_text TEXT, -- 穿着打扮
  location_name TEXT, -- 所在地点
  presence_status TEXT NOT NULL DEFAULT '在场' CHECK(presence_status IN ('在场', '离场')), -- 在场状态
  relation_text TEXT NOT NULL, -- 人际关系
  past_experience TEXT, -- 过往经历
  interaction_options TEXT -- 交互选项
);`
    },
    content: [
      ['row_id', '姓名', '性别', '年龄', '一句话介绍', '外貌特征', '穿着打扮', '所在地点', '在场状态', '人际关系', '过往经历', '交互选项']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: true,
      splitByRow: true,
      entryName: '重要角色表',
      entryType: 'keyword',
      keywords: '姓名',
      preventRecursion: true,
      injectionTemplate: '',
      extraIndexEnabled: true,
      extraIndexEntryName: '重要角色表-索引',
      extraIndexColumns: ['姓名', '一句话介绍'],
      extraIndexColumnModes: {
        '姓名': 'both',
        '一句话介绍': 'index_only'
      },
      extraIndexInjectionTemplate: `以下为已经登场过的重要角色：
<重要角色索引>
$1
</重要角色索引>`,
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 10000,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 10000,
        order: 8010
      },
      fixedEntryPlacement: {
        position: 'at_depth_as_system',
        depth: 10000,
        order: 99985
      },
      fixedIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 10000,
        order: 99986
      }
    },
    orderNo: 5
  },
  sheet_summary: {
    uid: 'sheet_summary',
    name: '纪要表',
    sourceData: {
      note: `轮次日志。每轮交互结束后立刻插入一条新记录。

【列定义】
- 列1: 编码索引 code_index（AM0001起递增，全表唯一）
- 列2: 时间跨度 time_span
- 列3: 概览 summary（≤30字）
- 列4: 纪要 chronicle_text（240-480字）
- 列5: 重要对话 key_dialogue（可NULL）

【强制约束】
1.编码索引格式 AMXXXX，从0001开始递增。
2.时间跨度格式为 "YYYY-MM-DD HH:MM ~ YYYY-MM-DD HH:MM"，覆盖本轮事件的实际时间范围。
3.概览一句话概括本轮纪要内容，≤30字。

4.纪要规范：
- 以第三方视角中立客观记录正文发生的一切，移除所有修辞与对话。不滥用环境描写、不进行动作细节分析、不加评论，不抒情，不升华。
- 用词直白生活化，避免正式措辞（如“达成协议”“确立计划”）。
- 结尾必须开放，在事件自然流动中结束，不得归纳状态或做出封闭式收束。
违例：故事仍在继续 / 新的篇章开启 / 二人关系迈入新阶段 / 未来等待着他们。
- 多轮交互整合为一条记录。
- 禁止内容：极端情绪（崩溃、狂喜、绝望等）、夸张、比喻、升华、情绪总结、支配欲、掌控欲、总结性收尾。

5.重要对话仅摘录直接推动剧情转折、揭示关键信息、改变人物关系/决策或构成承诺/誓约/约定的原文台词，标明说话人。排除寒暄、重复、情绪感叹。通常3句，最多5句，总token不超过150。`,
      initNode: '故事初始化时，插入一条新记录用于记录剧情。',
      deleteNode: '禁止。',
      updateNode: '禁止。',
      insertNode: `每轮交互结束后插入一条新记录。

【强制约束】
code_index、time_span、summary、chronicle_text 均 NOT NULL，不可写 NULL 或空串。
time_span 格式必须为 YYYY-MM-DD HH:MM ~ YYYY-MM-DD HH:MM。
code_index 格式必须为 AM0001 这种四位编号，且全表唯一。

SQL示例：INSERT INTO chronicle (code_index, time_span, summary, chronicle_text, key_dialogue) VALUES ('AM0036', '2026-02-04 08:00 ~ 2026-02-04 08:30', '一句话概括', '本轮纪要内容...', NULL);`,
      ddl: `CREATE TABLE chronicle ( -- 纪要表
  row_id INTEGER PRIMARY KEY, -- 行号
  code_index TEXT NOT NULL UNIQUE CHECK(code_index GLOB 'AM[0-9][0-9][0-9][0-9]'), -- 编码索引
  time_span TEXT NOT NULL CHECK(time_span GLOB '????-??-?? ??:?? ~ ????-??-?? ??:??'), -- 时间跨度
  summary TEXT NOT NULL, -- 概览
  chronicle_text TEXT NOT NULL, -- 纪要
  key_dialogue TEXT -- 重要对话
);`
    },
    content: [
      ['row_id', '编码索引', '时间跨度', '概览', '纪要', '重要对话']
    ],
    updateConfig: {
      uiSentinel: -1,
      contextDepth: -1,
      updateFrequency: -1,
      batchSize: -1,
      skipFloors: -1
    },
    exportConfig: {
      enabled: true,
      splitByRow: true,
      entryName: '纪要',
      entryType: 'keyword',
      keywords: '编码索引',
      preventRecursion: true,
      injectionTemplate: `<记忆回溯>
$1
</记忆回溯>`,
      extraIndexEnabled: true,
      extraIndexEntryName: '纪要索引',
      extraIndexColumns: ['编码索引', '时间跨度', '概览'],
      extraIndexColumnModes: {
        '编码索引': 'both',
        '时间跨度': 'both',
        '概览': 'index_only'
      },
      extraIndexInjectionTemplate: `<已发生的事件概览>
$1
</已发生的事件概览>`,
      entryPlacement: {
        position: 'at_depth_as_system',
        depth: 999,
        order: 10000
      },
      extraIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 1000,
        order: 10010
      },
      fixedEntryPlacement: {
        position: 'at_depth_as_system',
        depth: 9999,
        order: 99987
      },
      fixedIndexPlacement: {
        position: 'at_depth_as_system',
        depth: 9999,
        order: 99988
      }
    },
    orderNo: 10
  }
};

// ── Assembled default templates ─────────────────────────────────────────────

function createRelaxedSheet(sheet: TableSheet): TableSheet {
  const clone = deepClone(sheet);
  if (typeof clone.sourceData.ddl === 'string') {
    clone.sourceData.ddl = relaxDefaultTableDdl(clone.sourceData.ddl);
  }
  return clone;
}

function createRelaxedSheetMap(
  sheets: Readonly<Record<string, TableSheet>>,
): Record<string, TableSheet> {
  const result: Record<string, TableSheet> = {};
  for (const [sheetKey, sheet] of Object.entries(sheets)) {
    result[sheetKey] = createRelaxedSheet(sheet);
  }
  return result;
}

/** The 8 original default sheets keyed by their persisted `sheet_*` key (relaxed DDL). */
export const DEFAULT_SHEETS_MAP: Readonly<Record<string, TableSheet>> = createRelaxedSheetMap(RAW_GAME_SHEETS);

/** Romance-specialized sheet definitions keyed by their historical override keys (relaxed DDL). */
export const ROMANCE_SHEET_OVERRIDES: Readonly<Record<string, TableSheet>> = createRelaxedSheetMap(RAW_ROMANCE_SHEET_OVERRIDES);

function buildRomanceTemplateSheets(): Record<string, TableSheet> {
  const sheets = deepClone(DEFAULT_SHEETS_MAP) as Record<string, TableSheet>;
  const overridesByName = new Map<string, TableSheet>();
  for (const override of Object.values(ROMANCE_SHEET_OVERRIDES)) {
    overridesByName.set(override.name, override);
  }
  for (const [sheetKey, currentSheet] of Object.entries(sheets)) {
    const override = overridesByName.get(currentSheet.name);
    if (!override) continue;
    const nextSheet = deepClone(override);
    nextSheet.uid = currentSheet.uid || sheetKey;
    nextSheet.orderNo = currentSheet.orderNo ?? nextSheet.orderNo;
    sheets[sheetKey] = nextSheet;
  }
  return sheets;
}

/** Original 8-sheet default template (pre-romance; relaxed DDL). */
export const DEFAULT_GAME_TEMPLATE: TableDatabase = {
  ...(deepClone(DEFAULT_SHEETS_MAP) as Record<string, TableSheet>),
  mate: deepClone(DEFAULT_MATE_CONFIG),
};

/** Legacy current default template: 8 default sheets with romance overrides applied (relaxed DDL). */
export const DEFAULT_ROMANCE_TEMPLATE: TableDatabase = {
  ...buildRomanceTemplateSheets(),
  mate: deepClone(DEFAULT_MATE_CONFIG),
};

// ── Built-in presets & clone factories ──────────────────────────────────────

/**
 * Legacy `DEFAULT_TABLE_TEMPLATE_ACU` was the romance-overridden template, so
 * an omitted preset resolves to `romance` to keep existing chat behavior.
 */
export const DEFAULT_TEMPLATE_PRESET: BuiltinTemplatePreset = 'romance';

const BUILTIN_TEMPLATE_PRESETS: readonly BuiltinTemplatePresetInfo[] = [
  {
    id: 'game',
    name: '游戏默认模板',
    description: '原默认 8 张表，通用游戏模板。',
    isDefault: false,
  },
  {
    id: 'romance',
    name: '恋爱特化模板',
    description: '在默认 8 张表基础上，以恋爱特化内容覆盖全局数据表、主角信息表、重要角色表与纪要表。',
    isDefault: true,
  },
];

export function createDefaultGameTemplate(): TableDatabase {
  return deepClone(DEFAULT_GAME_TEMPLATE);
}

export function createDefaultRomanceTemplate(): TableDatabase {
  return deepClone(DEFAULT_ROMANCE_TEMPLATE);
}

export function createDefaultTemplate(preset: BuiltinTemplatePreset = DEFAULT_TEMPLATE_PRESET): TableDatabase {
  return preset === 'romance' ? createDefaultRomanceTemplate() : createDefaultGameTemplate();
}

export function listBuiltinTemplatePresets(): BuiltinTemplatePresetInfo[] {
  return BUILTIN_TEMPLATE_PRESETS.map(preset => ({ ...preset, isDefault: preset.id === DEFAULT_TEMPLATE_PRESET }));
}
