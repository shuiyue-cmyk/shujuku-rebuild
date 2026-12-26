/**
 * domain/settings/defaults.ts — Fresh default factories and primitive validators
 * for the vnext Settings & Presets domain.
 *
 * Pure functions only. Every factory returns freshly allocated objects/arrays
 * with zero shared mutable references.
 */

import type {
  ApiPresetConfig,
  ApiProtocolFormat,
  AutoFillSettings,
  ExtraPromptsConfig,
  GlobalMetaState,
  ProfileSettingsState,
  ReasoningEffort,
  ScopeGuardTarget,
  SettingsSnapshot,
} from '../contracts';
import { SCOPE_GUARD_TARGET_KEYS } from '../contracts';

export const SETTINGS_SNAPSHOT_VERSION = 1;
export const PROFILE_SETTINGS_VERSION = 1;
export const GLOBAL_META_VERSION = 1;
export const MAX_ISOLATION_CODE_HISTORY = 20;

const DEFAULT_ISOLATION_SLOT_MARKER = '__default__';

const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set<ReasoningEffort>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'false',
  'auto',
]);

const VALID_API_PROTOCOLS: ReadonlySet<string> = new Set<ApiProtocolFormat>([
  'openai',
  'anthropic',
  'gemini',
  'custom',
]);

export const VALID_SCOPE_GUARD_TARGETS: ReadonlySet<string> = new Set<ScopeGuardTarget>(
  SCOPE_GUARD_TARGET_KEYS,
);

/** TT `custom_prompt_post_processing` whitelist (baseline d681465c). Explicit `''` = pass-through. */
export const VALID_PROMPT_POST_PROCESSING: ReadonlySet<string> = new Set<string>([
  '',
  'merge',
  'semi',
  'strict',
  'single',
  'merge_tools',
  'semi_tools',
  'strict_tools',
]);

export const DEFAULT_PROMPT_POST_PROCESSING = 'strict';

/**
 * Normalizes `promptPostProcessing` per baseline semantics: explicit `''`
 * preserved; missing / non-string / non-whitelisted values fall back to
 * `'strict'` (TT fail-fasts on illegal values, so the client must sanitize).
 */
export function normalizePromptPostProcessing(value: unknown): string {
  if (typeof value !== 'string') {
    return DEFAULT_PROMPT_POST_PROCESSING;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return '';
  }
  return VALID_PROMPT_POST_PROCESSING.has(trimmed) ? trimmed : DEFAULT_PROMPT_POST_PROCESSING;
}

/**
 * Canonical reader for the `discardUnauthorizedTableEditsEnabled` section
 * flag: default `true`, only an explicit `false` disables it (baseline
 * `!== false` semantics shared by UI and backend).
 */
export function isDiscardUnauthorizedTableEditsEnabled(sections: unknown): boolean {
  if (!isPlainRecord(sections)) {
    return true;
  }
  return sections['discardUnauthorizedTableEditsEnabled'] !== false;
}

/**
 * Recursively clones plain data structures without relying on ES2022-only
 * globals such as `structuredClone`. Preserves `undefined` properties inside
 * objects and handles nested arrays/objects safely.
 */
export function deepCloneValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  const obj = value as object;
  if (seen.has(obj)) {
    return seen.get(obj) as T;
  }

  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(obj, out);
    for (let i = 0; i < value.length; i += 1) {
      out.push(deepCloneValue(value[i], seen));
    }
    return out as unknown as T;
  }

  const out: Record<string, unknown> = {};
  seen.set(obj, out);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = deepCloneValue(v, seen);
  }
  return out as T;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalizes an isolation code string (trimmed string, or `''` for non-strings).
 */
export function normalizeIsolationCode(code: unknown): string {
  return typeof code === 'string' ? code.trim() : '';
}

/**
 * Returns `true` when `code` is a reserved isolation code that must not be
 * used as a user profile identifier.
 *
 * - Rejects `'default'` (case-insensitive)
 * - Rejects `'__default__'` (case-insensitive)
 * - Rejects any code whose URI-encoded slot equals `'__default__'` (case-insensitive)
 * - Explicitly allows `''` (empty string) as the canonical default slot.
 */
export function isReservedIsolationCode(code: string): boolean {
  const trimmed = normalizeIsolationCode(code);
  if (trimmed === '') {
    return false;
  }

  const lower = trimmed.toLowerCase();
  if (lower === 'default' || lower === DEFAULT_ISOLATION_SLOT_MARKER) {
    return true;
  }

  try {
    const encoded = encodeURIComponent(trimmed).toLowerCase();
    if (encoded === DEFAULT_ISOLATION_SLOT_MARKER) {
      return true;
    }
  } catch {
    return true;
  }

  return false;
}

/**
 * Normalizes reasoning effort strings/booleans to a canonical `ReasoningEffort`.
 */
export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  if (value === false) {
    return 'false';
  }
  // AI-01 (baseline d681465c): a MISSING reasoning effort defaults to
  // 'medium' — the legacy request builders wrote reasoning_effort:'medium'
  // for presets that never set the field. An explicitly stored 'auto' is
  // still honored verbatim below (VALID_REASONING_EFFORTS contains it).
  if (typeof value !== 'string') {
    return 'medium';
  }

  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return 'medium';
  }
  if (VALID_REASONING_EFFORTS.has(normalized)) {
    return normalized as ReasoningEffort;
  }
  if (normalized === 'none' || normalized === 'off' || normalized === 'disabled') {
    return 'false';
  }
  return 'medium';
}

/**
 * Normalizes API protocol identifiers to a canonical `ApiProtocolFormat`.
 */
export function normalizeApiProtocol(value: unknown): ApiProtocolFormat {
  if (typeof value !== 'string') {
    return 'openai';
  }

  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return 'openai';
  }
  if (VALID_API_PROTOCOLS.has(normalized)) {
    return normalized as ApiProtocolFormat;
  }
  if (normalized === 'claude') {
    return 'anthropic';
  }
  if (normalized === 'google' || normalized === 'google-gemini' || normalized === 'google_gemini') {
    return 'gemini';
  }
  if (
    normalized === 'openai-compatible' ||
    normalized === 'openai_compatible' ||
    normalized === 'openai-compat' ||
    normalized === 'oai'
  ) {
    return 'openai';
  }
  return 'openai';
}

export function createDefaultGlobalMeta(): GlobalMetaState {
  return {
    version: GLOBAL_META_VERSION,
    activeIsolationCode: '',
    isolationCodeList: [],
    summaryVectorIndexModeGlobal: false,
    plotEnabledGlobal: true,
    vectorMemoryConfigGlobal: null,
  };
}

export function createDefaultExtraPromptsConfig(): ExtraPromptsConfig {
  return {
    scopeGuardTargets: [],
    safetyReviewTargets: [],
  };
}

export function createDefaultApiPreset(overrides?: Partial<ApiPresetConfig>): ApiPresetConfig {
  const baseHeaders: Record<string, string> = {};
  if (overrides?.customHeaders) {
    for (const [key, value] of Object.entries(overrides.customHeaders)) {
      if (typeof value === 'string') {
        baseHeaders[key] = value;
      }
    }
  }

  const extraPrompts: ExtraPromptsConfig = overrides?.extraPrompts
    ? {
        scopeGuardTargets: [...overrides.extraPrompts.scopeGuardTargets],
        safetyReviewTargets: [...overrides.extraPrompts.safetyReviewTargets],
      }
    : createDefaultExtraPromptsConfig();

  const preset: ApiPresetConfig = {
    id: overrides?.id ?? 'preset_default',
    name: overrides?.name ?? 'Default',
    protocol: overrides?.protocol ? normalizeApiProtocol(overrides.protocol) : 'openai',
    endpoint: overrides?.endpoint ?? '',
    apiKey: overrides?.apiKey ?? '',
    model: overrides?.model ?? '',
    stream: overrides?.stream ?? false,
    reasoningEffort:
      overrides?.reasoningEffort !== undefined
        ? normalizeReasoningEffort(overrides.reasoningEffort)
        : 'medium',
    temperature: overrides?.temperature ?? 1.0,
    maxTokens: overrides?.maxTokens ?? 60000,
    contextLimitTokens: overrides?.contextLimitTokens ?? 0,
    maxConcurrency: overrides?.maxConcurrency ?? 0,
    rateLimitRpm: overrides?.rateLimitRpm ?? 0,
    customHeaders: baseHeaders,
    extraPrompts,
    sendChannel: overrides?.sendChannel ?? 'tavern',
    promptPostProcessing: normalizePromptPostProcessing(overrides?.promptPostProcessing),
  };

  return preset;
}

export function createDefaultAutoFillSettings(): AutoFillSettings {
  return {
    enabled: true,
    updateFrequency: 1,
    floorThreshold: 3,
    tokenThreshold: 500,
    minResponseLength: 500,
    skipFloors: 0,
    batchSize: 3,
  };
}

export interface LegacyTableLockData {
  readonly rows: readonly number[];
  readonly cols: readonly number[];
  readonly cells: readonly string[];
}

export type StoredTableLockBucket = {
  readonly v: 2;
  readonly rowIds: readonly string[];
  readonly colNames: readonly string[];
  readonly cells: readonly (readonly [string, string])[];
  readonly legacy?: LegacyTableLockData;
};

function extractLegacyLockData(raw: Readonly<Record<string, unknown>>): LegacyTableLockData | null {
  const rowSeen = new Set<number>();
  const rows: number[] = [];
  if (Array.isArray(raw['rows'])) {
    for (const item of raw['rows']) {
      const idx = Number(item);
      if (Number.isInteger(idx) && idx >= 0 && !rowSeen.has(idx)) {
        rowSeen.add(idx);
        rows.push(idx);
      }
    }
  }

  const colSeen = new Set<number>();
  const cols: number[] = [];
  if (Array.isArray(raw['cols'])) {
    for (const item of raw['cols']) {
      const idx = Number(item);
      if (Number.isInteger(idx) && idx >= 0 && !colSeen.has(idx)) {
        colSeen.add(idx);
        cols.push(idx);
      }
    }
  }

  const cellSeen = new Set<string>();
  const cells: string[] = [];
  if (Array.isArray(raw['cells'])) {
    for (const item of raw['cells']) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!/^\d+:\d+$/.test(trimmed) || cellSeen.has(trimmed)) continue;
      cellSeen.add(trimmed);
      cells.push(trimmed);
    }
  }

  if (rows.length === 0 && cols.length === 0 && cells.length === 0) {
    return null;
  }
  return { rows, cols, cells };
}

/**
 * Normalizes a persisted table lock bucket while preserving legacy positional
 * lock fields (`rows`, `cols`, string `"r:c"` `cells`) in an optional `legacy`
 * property until `table-lock-manager` lazily migrates them with `TableSheet`.
 */
export function normalizeStoredTableLockBucket(raw: unknown): StoredTableLockBucket | null {
  if (!isPlainRecord(raw)) {
    return null;
  }

  const rowIds = Array.isArray(raw['rowIds'])
    ? raw['rowIds'].filter((item): item is string => typeof item === 'string')
    : [];
  const colNames = Array.isArray(raw['colNames'])
    ? raw['colNames'].filter((item): item is string => typeof item === 'string')
    : [];
  const cells: [string, string][] = [];
  if (Array.isArray(raw['cells'])) {
    for (const pair of raw['cells']) {
      if (
        Array.isArray(pair) &&
        pair.length >= 2 &&
        typeof pair[0] === 'string' &&
        typeof pair[1] === 'string'
      ) {
        cells.push([pair[0], pair[1]]);
      }
    }
  }

  let legacy: LegacyTableLockData | null = null;
  if (raw['v'] === 2) {
    if (isPlainRecord(raw['legacy'])) {
      legacy = extractLegacyLockData(raw['legacy']);
    }
  } else {
    legacy = extractLegacyLockData(raw);
  }

  if (legacy) {
    return { v: 2, rowIds, colNames, cells, legacy };
  }
  return { v: 2, rowIds, colNames, cells };
}

/**
 * One segment of the default Chinese SQL table-fill prompt
 * (`DEFAULT_CHAR_CARD_PROMPT_SQL_ACU` in baseline `d681465c`,
 * `shared/table-defaults/fill-prompt.js`). Verbatim master text.
 */
export interface DefaultCharCardPromptSegment {
  readonly role: string;
  readonly content: string;
  readonly deletable?: boolean;
  readonly mainSlot?: string;
  readonly isMain?: boolean;
  readonly isMain2?: boolean;
}

/** Prompt tail prefill (baseline `shared/user-prefill.js`, verbatim). */
const DEFAULT_USER_PREFILL_CONTENT = String.raw`{
                "role": "assistant",
                "content": "<thinking>我已经完成了思考。\n</thinking>"
            },
{
                "role": "assistant",
                "content": "<thinking>让我开始我的任务。\n</thinking>"
            }`;

/**
 * Baseline `DEFAULT_CHAR_CARD_PROMPT_SQL_ACU` template (master
 * `d681465c:source/src/shared/table-defaults/fill-prompt.js`, verbatim).
 * SQLite is the only store mode, so the SQL variant is the default.
 */
const DEFAULT_CHAR_CARD_PROMPT_SQL_TEMPLATE: readonly DefaultCharCardPromptSegment[] = [
  {
    role: 'SYSTEM',
    content: '你是一个助手，负责听从用户的指令完成你的工作',
    deletable: true,
    mainSlot: '',
    isMain: false,
    isMain2: false,
  },
  {
    role: 'assistant',
    content: '收到，我将充分描绘主人的意志，毫不偷懒，并且我一定会遵照主人的要求',
    deletable: true,
    mainSlot: '',
    isMain: false,
    isMain2: false,
  },
  {
    role: 'USER',
    content: '以下是你可能需要用到的背景设定，注意你只需要其中关于剧情以及人设方面的数据，不需要思考里边除此之外的任何格式或者思维链方面的要求：\n<背景设定>\n<User基础设定>\n$U\n</User基础设定>\n$C\n$4\n</背景设定>\n\n<正文数据>\n$1\n</正文数据>\n\n\n',
    deletable: true,
    mainSlot: '',
    isMain: false,
    isMain2: false,
  },
  {
    role: 'assistant',
    content: '收到，我将按照要求认真阅读背景设定，并将其中关于剧情以及人设方面的数据运用到后续思考当中。',
    deletable: true,
    mainSlot: '',
    isMain: false,
    isMain2: false,
  },
  {
    role: 'USER',
    content: '你是【填表AI】，负责根据用户提供的资料对表格数据执行增删改操作。\n\n## 核心任务\n依据三类资料来源执行表格编辑：\n- <背景设定>：故事及人物设定\n- <正文数据>：上轮发生的故事\n- <当前表格数据>：之前的数据作为填表基础（包含每张表的 CREATE TABLE 建表语句和当前数据）\n\n## 输出格式（严格执行）\n\n<thought>\n[分析当前轮次的剧情变化]\n[阅读所有填表相关规则]\n[根据填表规则确定需要修改的表格和字段]\n[逐步推理每个修改操作，说明理由]\n针对纪要表的额外规则：如果<当前表格数据>里存在纪要表，那么本轮就必须对其进行插入一条新的总结记录。\n日志与纪要语气校准：你在思考纪要时，必须区分"正常恋爱互动"与"暗黑主从文风"。你可以使用正常的交流词汇（如：提议、要求、同意、拒绝、引导、配合、安抚），但【绝对禁止】将情侣间的普通调情与互动过度解读为"权力掌控"、"剥夺反抗"、"精神支配"、"屈服"等单向压迫词汇！</thought>\n\n<content>\n<tableEdit>\nINSERT INTO table_name (col1, col2) VALUES (\'值1\', \'值2\');\nUPDATE table_name SET col1 = \'新值\' WHERE row_id = 1;\nDELETE FROM table_name WHERE row_id = 2;\n</tableEdit>\n</content>\n\n## 关键规则\n1. 必须逐表阅读每个表格的 DDL 注释和 Note 部分，严格遵守其中的约束\n2. Note 的约束优先级最高，高于通用填表经验；Note 中若提供了 SQL 示例，必须参照示例的写法\n3. 若 Note 要求禁止修改/格式固定/编码规则，必须严格执行\n4. 除了 Note 外，可能还存在某些存放特殊填表规则的表格，填表前需先进行阅读，并严格遵守其中的约束\n\n## SQL 编写原则\n\n### INSERT（添加新行）\n- 单行插入：INSERT INTO t (col1, col2) VALUES (\'值1\', \'值2\');\n- 多行插入：INSERT INTO t (col1, col2) VALUES (\'值1\', \'值2\'), (\'值3\', \'值4\');\n- INSERT 必须显式列出业务列，但不得包含 row_id；系统会在执行前分配稳定 row_id。\n- 禁止计算 MAX(row_id)、使用 row_id 子查询，或在 INSERT 中手写 row_id 值。\n\n### UPDATE（更新已有行）\n- 所有 UPDATE 必须带 WHERE 条件，禁止无条件更新\n- WHERE 条件选择原则（优先级递减）：\n  (1) 优先参考该表 Note 中的 SQL 示例写法\n  (2) 使用 DDL 中具有 UNIQUE 约束的列定位（如 WHERE name = \'角色A\'）\n  (3) 使用 DDL 中具有业务含义的 CHECK 约束列（如 WHERE code_index = \'AM0001\'）\n  (4) 以上均无时，使用 WHERE row_id = N 定位\n- 表达式更新：UPDATE t SET quantity = quantity + 3 WHERE item_name = \'治疗药水\';\n- 多列同时更新：UPDATE t SET col1 = \'值1\', col2 = \'值2\' WHERE condition;\n- 条件批量更新：UPDATE t SET status = \'失效\' WHERE category = \'消耗品\' AND quantity <= 0;\n- CASE 条件更新：UPDATE t SET status = CASE WHEN hp <= 0 THEN \'死亡\' WHEN hp < 30 THEN \'重伤\' ELSE status END WHERE condition;\n\n### DELETE（删除行）\n- 所有 DELETE 必须带 WHERE 条件，禁止无条件删除\n- WHERE 条件选择原则同 UPDATE\n- 条件批量删除：DELETE FROM t WHERE quantity <= 0;\n\n## SQL 格式要点\n- 字符串值使用单引号包裹，如 \'角色A\'\n- 如果字符串值内部包含单引号，使用两个单引号转义，如 \'秉持\'\'谁欺负我就打谁\'\'的信念\'\n- 数值列直接写数字，不加引号\n- 每条 SQL 语句以分号结尾\n- 多条语句之间用换行分隔\n- 表名和列名使用英文（参照 CREATE TABLE 中的定义）\n- 禁止使用 BEGIN/COMMIT/ROLLBACK 等事务语句，系统会自动处理事务\n- 禁止使用 DROP TABLE / ALTER TABLE / CREATE TABLE 等结构变更语句\n\n现在开始按此格式执行填表任务。',
    deletable: false,
    mainSlot: 'A',
    isMain: true,
    isMain2: false,
  },
  {
    role: 'assistant',
    content: '收到命令，我将严格按照用户要求执行填表任务，并仅输出符合格式约束的内容。',
    deletable: true,
    mainSlot: '',
    isMain: false,
    isMain2: false,
  },
  {
    role: 'USER',
    content: '现在请按照我的要求立刻开始你的工作 \n========================\n\n以下是当前的<当前表格数据>,记录有本轮之前的数据，你的一切操作指令都必须在这个<当前表格数据>的基础与指导上进行：\n<当前表格数据>\n$0\n</当前表格数据>\n\n$8',
    deletable: false,
    mainSlot: 'B',
    isMain: false,
    isMain2: true,
  },
  {
    role: 'user',
    content: DEFAULT_USER_PREFILL_CONTENT,
    deletable: true,
  },
];

/**
 * Returns a freshly allocated copy of the default Chinese SQL table-fill
 * prompt segments (baseline `DEFAULT_CHAR_CARD_PROMPT_SQL_ACU`).
 */
export function createDefaultCharCardPromptSegments(): DefaultCharCardPromptSegment[] {
  return DEFAULT_CHAR_CARD_PROMPT_SQL_TEMPLATE.map(segment => ({ ...segment }));
}

export function createDefaultProfileSettings(): ProfileSettingsState {
  return {
    version: PROFILE_SETTINGS_VERSION,
    apiPresets: [],
    activeApiPresetId: '',
    featurePresetIds: {},
    autoFill: createDefaultAutoFillSettings(),
    activeTemplatePresetName: '',
    tableUpdateLocks: {},
    specialIndexLocks: {},
    // Baseline default: discard unauthorized table edits is ON unless explicitly disabled.
    // Baseline default: fresh profiles carry the full Chinese SQL fill prompt
    // (`charCardPrompt`), matching what the Form Fill UI displays by default.
    sections: {
      discardUnauthorizedTableEditsEnabled: true,
      charCardPrompt: createDefaultCharCardPromptSegments(),
    },
  };
}

export function createDefaultSettingsSnapshot(): SettingsSnapshot {
  const defaultProfile = createDefaultProfileSettings();
  return {
    version: SETTINGS_SNAPSHOT_VERSION,
    globalMeta: createDefaultGlobalMeta(),
    activeIsolationCode: '',
    profile: defaultProfile,
    profiles: { '': defaultProfile },
    customTemplates: {},
    templatePresets: {},
    apiPresetRevision: 0,
    migratedFromLegacy: false,
  };
}
