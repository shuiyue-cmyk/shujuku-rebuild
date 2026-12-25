import { computed, ref, type ComputedRef, type Ref } from "vue";
import type { AutoFillSettings } from "../../domain/contracts";
import { getUiBridge, getUiLogger } from "../../ui-bridge";
import { useToastStore } from "../stores/toast-store";
import { downloadJsonToHost_ACU } from "../bootstrap/host-download";

type MessageKind = "info" | "success" | "warning" | "error";

export interface FormFillPromptSegment {
  role: string;
  content: string;
  deletable?: boolean;
  mainSlot?: "A" | "B" | "";
  isMain?: boolean;
  isMain2?: boolean;
}

export interface FormFillRulePair {
  start: string;
  end: string;
}

export interface FormFillNumberField {
  key: NumberSettingKey;
  label: string;
  value: number;
  min: number;
  step: number;
  hint: string;
}

export interface FormFillMessage {
  kind: MessageKind;
  text: string;
  scope: "settings" | "prompt";
}

export type NumberSettingKey =
  | "autoUpdateThreshold"
  | "autoUpdateFrequency"
  | "updateBatchSize"
  | "maxConcurrentGroups"
  | "skipUpdateFloors"
  | "retainRecentLayers"
  | "autoUpdateTokenThreshold"
  | "tableFillMinResponseLength"
  | "tableMaxRetries";

export interface FormFillSettingsState {
  numberFields: ComputedRef<FormFillNumberField[]>;
  tableApiPreset: Ref<string>;
  tableEditLastPairOnly: Ref<boolean>;
  discardUnauthorizedTableEditsEnabled: Ref<boolean>;
  nativeToolsEnabled: Ref<boolean>;
  /**
   * 工具开关的锁定原因（非空即 UI 应置灰）。提示词被手动编辑过时返回说明文案：
   * 自定义主段不会被工具版覆盖（运行时只逐字替换默认主段），开着工具等于要求模型
   * 调用一个用户提示词里根本没提的东西。
   */
  nativeToolsLockedReason: ComputedRef<string>;
  /** UI 置灰判据：锁定且当前是关闭态（已开启时必须留可关的出口）。 */
  nativeToolsDisabled: ComputedRef<boolean>;
  extractRules: Ref<FormFillRulePair[]>;
  excludeRules: Ref<FormFillRulePair[]>;
  promptSegments: Ref<FormFillPromptSegment[]>;
  promptTemplateMode: ComputedRef<"default" | "custom">;
  message: Ref<FormFillMessage | null>;
  promptDirty: Ref<boolean>;
  refresh: () => void;
  /** Returns true when the write was accepted (bridge present); persistence failure surfaces async via message/toast. */
  setTableApiPreset: (value: string) => boolean;
  setNumber: (key: NumberSettingKey, value: number | string) => void;
  setNumbers: (
    patch: Partial<Record<NumberSettingKey, number | string>>,
  ) => void;
  setTableEditLastPairOnly: (value: boolean) => void;
  setDiscardUnauthorizedTableEditsEnabled: (value: boolean) => void;
  setNativeToolsEnabled: (value: boolean) => void;
  setExtractRules: (rules: FormFillRulePair[]) => void;
  setExcludeRules: (rules: FormFillRulePair[]) => void;
  addPromptSegment: (position: "top" | "bottom") => void;
  deletePromptSegment: (index: number) => void;
  updatePromptSegment: (
    index: number,
    patch: Partial<FormFillPromptSegment>,
  ) => void;
  savePrompt: () => void;
  resetPrompt: () => void;
  importPromptFile: (file: File) => Promise<void>;
  exportPrompt: () => void;
}

const DEFAULT_AUTO_UPDATE_THRESHOLD = 3;
const DEFAULT_AUTO_UPDATE_FREQUENCY = 1;
const DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD = 500;
const DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH = DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD;

const USER_PREFILL_CONTENT = String.raw`{
                "role": "assistant",
                "content": "<thinking>我已经完成了思考。\n</thinking>"
            },
{
                "role": "assistant",
                "content": "<thinking>让我开始我的任务。\n</thinking>"
            }`;

const DEFAULT_CHAR_CARD_PROMPT: readonly FormFillPromptSegment[] = [
  {
    role: "SYSTEM",
    content: "你是一个助手，负责听从用户的指令完成你的工作",
    deletable: true,
    mainSlot: "",
    isMain: false,
    isMain2: false,
  },
  {
    role: "assistant",
    content: "收到，我将充分描绘主人的意志，毫不偷懒，并且我一定会遵照主人的要求",
    deletable: true,
    mainSlot: "",
    isMain: false,
    isMain2: false,
  },
  {
    role: "USER",
    content:
      "以下是你可能需要用到的背景设定，注意你只需要其中关于剧情以及人设方面的数据，不需要思考里边除此之外的任何格式或者思维链方面的要求：\n<背景设定>\n<User基础设定>\n$U\n</User基础设定>\n$C\n$4\n</背景设定>\n\n<正文数据>\n$1\n</正文数据>\n\n\n",
    deletable: true,
    mainSlot: "",
    isMain: false,
    isMain2: false,
  },
  {
    role: "assistant",
    content: "收到，我将按照要求认真阅读背景设定，并将其中关于剧情以及人设方面的数据运用到后续思考当中。",
    deletable: true,
    mainSlot: "",
    isMain: false,
    isMain2: false,
  },
  {
    role: "USER",
    content:
      '你是【填表AI】，负责根据用户提供的资料对表格数据执行增删改操作。\n\n## 核心任务\n依据三类资料来源执行表格编辑：\n- <背景设定>：故事及人物设定\n- <正文数据>：上轮发生的故事\n- <当前表格数据>：之前的数据作为填表基础（包含每张表的 CREATE TABLE 建表语句和当前数据）\n\n## 输出格式（严格执行）\n\n<thought>\n[分析当前轮次的剧情变化]\n[阅读所有填表相关规则]\n[根据填表规则确定需要修改的表格和字段]\n[逐步推理每个修改操作，说明理由]\n针对纪要表的额外规则：如果<当前表格数据>里存在纪要表，那么本轮就必须对其进行插入一条新的总结记录。\n日志与纪要语气校准：你在思考纪要时，必须区分"正常恋爱互动"与"暗黑主从文风"。你可以使用正常的交流词汇（如：提议、要求、同意、拒绝、引导、配合、安抚），但【绝对禁止】将情侣间的普通调情与互动过度解读为"权力掌控"、"剥夺反抗"、"精神支配"、"屈服"等单向压迫词汇！</thought>\n\n<content>\n<tableEdit>\nINSERT INTO table_name (col1, col2) VALUES (\'值1\', \'值2\');\nUPDATE table_name SET col1 = \'新值\' WHERE row_id = 1;\nDELETE FROM table_name WHERE row_id = 2;\n</tableEdit>\n</content>\n\n## 关键规则\n1. 必须逐表阅读每个表格的 DDL 注释和 Note 部分，严格遵守其中的约束\n2. Note 的约束优先级最高，高于通用填表经验；Note 中若提供了 SQL 示例，必须参照示例的写法\n3. 若 Note 要求禁止修改/格式固定/编码规则，必须严格执行\n4. 除了 Note 外，可能还存在某些存放特殊填表规则的表格，填表前需先进行阅读，并严格遵守其中的约束\n\n## SQL 编写原则\n\n### INSERT（添加新行）\n- 单行插入：INSERT INTO t (col1, col2) VALUES (\'值1\', \'值2\');\n- 多行插入：INSERT INTO t (col1, col2) VALUES (\'值1\', \'值2\'), (\'值3\', \'值4\');\n- INSERT 必须显式列出业务列，但不得包含 row_id；系统会在执行前分配稳定 row_id。\n- 禁止计算 MAX(row_id)、使用 row_id 子查询，或在 INSERT 中手写 row_id 值。\n\n### UPDATE（更新已有行）\n- 所有 UPDATE 必须带 WHERE 条件，禁止无条件更新\n- WHERE 条件选择原则（优先级递减）：\n  (1) 优先参考该表 Note 中的 SQL 示例写法\n  (2) 使用 DDL 中具有 UNIQUE 约束的列定位（如 WHERE name = \'角色A\'）\n  (3) 使用 DDL 中具有业务含义的 CHECK 约束列（如 WHERE code_index = \'AM0001\'）\n  (4) 以上均无时，使用 WHERE row_id = N 定位\n- 表达式更新：UPDATE t SET quantity = quantity + 3 WHERE item_name = \'治疗药水\';\n- 多列同时更新：UPDATE t SET col1 = \'值1\', col2 = \'值2\' WHERE condition;\n- 条件批量更新：UPDATE t SET status = \'失效\' WHERE category = \'消耗品\' AND quantity <= 0;\n- CASE 条件更新：UPDATE t SET status = CASE WHEN hp <= 0 THEN \'死亡\' WHEN hp < 30 THEN \'重伤\' ELSE status END WHERE condition;\n\n### DELETE（删除行）\n- 所有 DELETE 必须带 WHERE 条件，禁止无条件删除\n- WHERE 条件选择原则同 UPDATE\n- 条件批量删除：DELETE FROM t WHERE quantity <= 0;\n\n## SQL 格式要点\n- 字符串值使用单引号包裹，如 \'角色A\'\n- 如果字符串值内部包含单引号，使用两个单引号转义，如 \'秉持\'\'谁欺负我就打谁\'\'的信念\'\n- 数值列直接写数字，不加引号\n- 每条 SQL 语句以分号结尾\n- 多条语句之间用换行分隔\n- 表名和列名使用英文（参照 CREATE TABLE 中的定义）\n- 禁止使用 BEGIN/COMMIT/ROLLBACK 等事务语句，系统会自动处理事务\n- 禁止使用 DROP TABLE / ALTER TABLE / CREATE TABLE 等结构变更语句\n\n现在开始按此格式执行填表任务。',
    deletable: false,
    mainSlot: "A",
    isMain: true,
    isMain2: false,
  },
  {
    role: "assistant",
    content: "收到命令，我将严格按照用户要求执行填表任务，并仅输出符合格式约束的内容。",
    deletable: true,
    mainSlot: "",
    isMain: false,
    isMain2: false,
  },
  {
    role: "USER",
    content:
      "现在请按照我的要求立刻开始你的工作 \n========================\n\n以下是当前的<当前表格数据>,记录有本轮之前的数据，你的一切操作指令都必须在这个<当前表格数据>的基础与指导上进行：\n<当前表格数据>\n$0\n</当前表格数据>\n\n$8",
    deletable: false,
    mainSlot: "B",
    isMain: false,
    isMain2: true,
  },
  {
    role: "user",
    content: USER_PREFILL_CONTENT,
    deletable: true,
  },
];

const TABLE_SQL_TOOL_SECTION = `分析完成后，有修改时必须调用 table_sql 工具提交，可以分批提交：
- sql 参数填写本批新增的完整语句，只允许 INSERT / UPDATE / DELETE，例如：
INSERT INTO table_name (col1, col2) VALUES ('值1', '值2');
UPDATE table_name SET col1 = '新值' WHERE row_id = 1;
DELETE FROM table_name WHERE row_id = 2;
- 收到回执后，逐表对照原任务、正文和表格规则核对遗漏（包括必要的纪要）。后续只提交尚未接收的修改。
- 各表按自身规则填写。无需更新的表省略，允许留空且没有填写依据的表或字段保留原样。
- 确认没有待提交的修改时，单独调用 table_fill_done（confirmed 填 true）。整批无需修改时，首轮直接调用 table_fill_done。
- 表格修改只能通过 table_sql 工具提交，正文中不要再写任何 SQL。`;

function extractThoughtSteps(content: string): string | null {
  const start = content.indexOf("<thought>");
  const end = content.indexOf("</thought>", start);
  if (start < 0 || end < 0) return null;
  return content.slice(start + "<thought>".length, end).trim();
}

function replacePromptSection(
  content: string,
  startMarker: string,
  endMarker: string,
  replacement: string,
): string | null {
  const start = content.indexOf(startMarker);
  const end = content.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0) return null;
  return `${content.slice(0, start)}${replacement}${content.slice(end)}`;
}

function buildTableSqlToolPrompt(content: unknown): string {
  const text = typeof content === "string" ? content : String(content ?? "");
  if (!text) return text;
  const steps = extractThoughtSteps(text);
  if (steps === null) return text;
  const section = `## 输出格式（严格执行）

先在正文中完成分析，可写在 <thought></thought> 内：
${steps}

${TABLE_SQL_TOOL_SECTION}

`;
  const replaced = replacePromptSection(text, "## 输出格式（严格执行）", "## 关键规则", section);
  if (replaced === null) return text;
  return replaced.replace(
    "现在开始按此格式执行填表任务。",
    "现在开始分析，提交需要的修改，并在核对后调用 table_fill_done 结束本轮。",
  );
}

function buildTableFillDefaultPromptSegments(
  segments: readonly FormFillPromptSegment[],
  toolEnabled: boolean,
): FormFillPromptSegment[] {
  if (toolEnabled !== true) return segments.map((segment) => ({ ...segment }));
  return segments.map((segment) => (
    (segment.mainSlot === "A" || segment.isMain) && typeof segment.content === "string"
      ? { ...segment, content: buildTableSqlToolPrompt(segment.content) }
      : { ...segment }
  ));
}

const NUMBER_FIELD_META: Array<Omit<FormFillNumberField, "value">> = [
  {
    key: "autoUpdateThreshold",
    label: "填表上下文层数",
    min: 0,
    step: 1,
    hint: "自动填表触发时最多处理最近 N 层 AI 回复。",
  },
  {
    key: "autoUpdateFrequency",
    label: "自动填表频率",
    min: 1,
    step: 1,
    hint: "每N层AI回复更新一次。",
  },
  {
    key: "updateBatchSize",
    label: "批处理层数",
    min: 1,
    step: 1,
    hint: "每次填表合并处理 N 层 AI 回复。",
  },
  {
    key: "maxConcurrentGroups",
    label: "最大并发更新组数",
    min: 1,
    step: 1,
    hint: "同时填表的表格分组数，默认 1。大于 1 时多个分组会同时调用填表 API，越大越快，但 API 压力和排查难度也越高。",
  },
  {
    key: "skipUpdateFloors",
    label: "跳过最新回复数",
    min: 0,
    step: 1,
    hint: "忽略最新N层回复，避免未稳定内容写入。",
  },
  {
    key: "retainRecentLayers",
    label: "保留数据层数",
    min: 0,
    step: 1,
    hint: "清理超出保留范围的数据，影响文件大小和楼层回溯，不影响聊天记录与数据呈现。",
  },
  {
    key: "autoUpdateTokenThreshold",
    label: "正文回复最小长度",
    min: 0,
    step: 1,
    hint: "最新一条 AI 正文短于此值时，跳过这一层的自动填表。0 为不限制。",
  },
  {
    key: "tableFillMinResponseLength",
    label: "填表 AI 回复最小长度",
    min: 0,
    step: 1,
    hint: "从填表回复正文提取修改时，短于此值会重试。0 为不限制。原生工具提交按操作和完成回执校验。",
  },
  {
    key: "tableMaxRetries",
    label: "填表最大重试",
    min: 1,
    step: 1,
    hint: "失败时重试次数上限。",
  },
];

const FALLBACKS: Record<NumberSettingKey, number> = {
  autoUpdateThreshold: DEFAULT_AUTO_UPDATE_THRESHOLD,
  autoUpdateFrequency: DEFAULT_AUTO_UPDATE_FREQUENCY,
  updateBatchSize: 3,
  maxConcurrentGroups: 1,
  skipUpdateFloors: 0,
  retainRecentLayers: 100,
  autoUpdateTokenThreshold: DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD,
  tableFillMinResponseLength: DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH,
  tableMaxRetries: 3,
};

// Runtime-scoped pending overlay so synchronous composable actions (savePrompt,
// setNativeToolsEnabled, refresh, etc.) observe their writes immediately while
// ISettingsDomain.withWrite persists asynchronously.
interface PendingFormFillOverlay {
  numbers: Partial<Record<NumberSettingKey, number>>;
  tableApiPreset?: string;
  tableEditLastPairOnly?: boolean;
  discardUnauthorizedTableEditsEnabled?: boolean;
  tableFillNativeToolsEnabled?: boolean;
  tableContextExtractRules?: FormFillRulePair[];
  tableContextExcludeRules?: FormFillRulePair[];
  charCardPrompt?: FormFillPromptSegment[];
}

const pendingOverlayByRuntime = new WeakMap<object, PendingFormFillOverlay>();

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeNonNegativeInteger(value: unknown, fallbackValue = 0): number {
  const num = Number(value);
  if (Number.isFinite(num) && num >= 0) return Math.floor(num);
  const fallback = Number(fallbackValue);
  return Number.isFinite(fallback) && fallback >= 0 ? Math.floor(fallback) : 0;
}

function normalizePositiveInteger(value: unknown, fallbackValue = 1): number {
  const num = Math.floor(Number(value));
  if (Number.isFinite(num) && num > 0) return num;
  const fallback = Math.floor(Number(fallbackValue));
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 1;
}

function normalizeNumber(key: NumberSettingKey, value: unknown): number {
  const meta = NUMBER_FIELD_META.find((item) => item.key === key);
  const fallback = FALLBACKS[key];
  const normalized =
    (meta?.min ?? 0) > 0
      ? normalizePositiveInteger(value, fallback)
      : normalizeNonNegativeInteger(value, fallback);
  return Math.max(meta?.min ?? 0, normalized);
}

function parseTagList(input: string): string[] {
  if (!input || typeof input !== "string") return [];
  return input
    .split(/[,，\s]+/g)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => t.replace(/[<>]/g, ""));
}

function buildBoundaryRulesFromLegacyTags(tagsText = ""): FormFillRulePair[] {
  return parseTagList(tagsText).map((tag) => ({
    start: `<${tag}`,
    end: `</${tag}>`,
  }));
}

function normalizeBoundaryRules(rulesInput: unknown, legacyTags = ""): FormFillRulePair[] {
  const normalized: FormFillRulePair[] = [];
  const dedup = new Set<string>();

  const pushRule = (startRaw: unknown, endRaw: unknown): void => {
    const start = String(startRaw ?? "").trim();
    const end = String(endRaw ?? "").trim();
    if (!start || !end) return;
    const key = `${start}\u0000${end}`;
    if (dedup.has(key)) return;
    dedup.add(key);
    normalized.push({ start, end });
  };

  if (Array.isArray(rulesInput)) {
    for (const rule of rulesInput) {
      if (!rule) continue;
      if (typeof rule === "string") {
        const parts = rule.split("|");
        if (parts.length >= 2) {
          const start = parts.shift();
          const end = parts.join("|");
          pushRule(start, end);
        }
        continue;
      }
      if (isPlainRecord(rule)) {
        pushRule(
          rule["start"] ?? rule["begin"] ?? rule["open"],
          rule["end"] ?? rule["close"] ?? rule["finish"],
        );
      }
    }
  }

  if (normalized.length === 0) {
    for (const rule of buildBoundaryRulesFromLegacyTags(legacyTags)) {
      pushRule(rule.start, rule.end);
    }
  }

  return normalized;
}

function normalizeRules(
  rules: unknown,
  legacy = "",
  _kind: "extract" | "exclude",
): FormFillRulePair[] {
  return normalizeBoundaryRules(rules, legacy);
}

function coerceRulePairs(rules: unknown): FormFillRulePair[] {
  return Array.isArray(rules)
    ? rules.map((rule) => {
        const rec = isPlainRecord(rule) ? rule : {};
        return {
          start: String(rec["start"] ?? ""),
          end: String(rec["end"] ?? ""),
        };
      })
    : [];
}

function normalizeRole(raw: unknown): string {
  const role = String(raw || "USER").trim();
  if (role === "assistant") return "assistant";
  if (role.toUpperCase() === "SYSTEM") return "SYSTEM";
  if (role.toUpperCase() === "USER") return "USER";
  if (role.toUpperCase() === "ASSISTANT") return "assistant";
  return role || "USER";
}

function normalizePromptSegment(raw: unknown): FormFillPromptSegment {
  const rec = isPlainRecord(raw) ? raw : {};
  const slot: "A" | "B" | "" =
    rec["mainSlot"] === "A" || rec["isMain"] === true
      ? "A"
      : rec["mainSlot"] === "B" || rec["isMain2"] === true
        ? "B"
        : "";
  return {
    role: normalizeRole(rec["role"]),
    content: String(rec["content"] ?? ""),
    deletable: slot ? false : rec["deletable"] !== false,
    mainSlot: slot,
    isMain: slot === "A",
    isMain2: slot === "B",
  };
}

function normalizePromptSegments(input: unknown): FormFillPromptSegment[] {
  const source: readonly unknown[] = Array.isArray(input)
    ? input
    : typeof input === "string" && input.trim()
      ? [{ role: "USER", content: input }]
      : DEFAULT_CHAR_CARD_PROMPT;
  const segments = source.map(normalizePromptSegment);
  return ensureUniqueSlots(segments);
}

function ensureUniqueSlots(
  segments: FormFillPromptSegment[],
): FormFillPromptSegment[] {
  const next = segments.map((seg) => ({ ...seg }));
  for (const slot of ["A", "B"] as const) {
    let first = -1;
    for (let i = 0; i < next.length; i += 1) {
      const current = next[i];
      if (!current || current.mainSlot !== slot) continue;
      if (first === -1) {
        first = i;
        current.deletable = false;
        current.isMain = slot === "A";
        current.isMain2 = slot === "B";
      } else {
        current.mainSlot = "";
        current.isMain = false;
        current.isMain2 = false;
        current.deletable = current.deletable !== false;
      }
    }
  }
  return next;
}

function preparePromptForSave(
  segments: FormFillPromptSegment[],
): FormFillPromptSegment[] {
  return ensureUniqueSlots(segments).map((seg) => ({
    role: normalizeRole(seg.role),
    content: String(seg.content || ""),
    deletable: seg.mainSlot ? false : seg.deletable !== false,
    mainSlot: seg.mainSlot || "",
    isMain: seg.mainSlot === "A",
    isMain2: seg.mainSlot === "B",
  }));
}

function readOverlay(): PendingFormFillOverlay | null {
  const bridge = getUiBridge();
  if (!bridge) return null;
  return pendingOverlayByRuntime.get(bridge.runtime) ?? null;
}

function readActiveProfile(): {
  autoFill: AutoFillSettings | null;
  featurePresetTable: string;
  sections: Readonly<Record<string, unknown>>;
} {
  const bridge = getUiBridge();
  if (!bridge) {
    return { autoFill: null, featurePresetTable: "", sections: {} };
  }
  const profile = bridge.runtime.services.settings.getActiveProfile();
  return {
    autoFill: profile.autoFill,
    featurePresetTable: String(profile.featurePresetIds.table ?? ""),
    sections: profile.sections,
  };
}

function readNumberRaw(key: NumberSettingKey): unknown {
  const overlay = readOverlay();
  if (overlay && Object.prototype.hasOwnProperty.call(overlay.numbers, key)) {
    return overlay.numbers[key];
  }
  const { autoFill, sections } = readActiveProfile();
  switch (key) {
    case "autoUpdateThreshold":
      return autoFill?.floorThreshold ?? sections["autoUpdateThreshold"];
    case "autoUpdateFrequency":
      return autoFill?.updateFrequency ?? sections["autoUpdateFrequency"];
    case "updateBatchSize":
      return autoFill?.batchSize ?? sections["updateBatchSize"];
    case "skipUpdateFloors":
      return autoFill?.skipFloors ?? sections["skipUpdateFloors"];
    case "autoUpdateTokenThreshold":
      return autoFill?.tokenThreshold ?? sections["autoUpdateTokenThreshold"];
    case "tableFillMinResponseLength":
      return autoFill?.minResponseLength ?? sections["tableFillMinResponseLength"];
    default:
      return sections[key];
  }
}

function readTableApiPreset(): string {
  const overlay = readOverlay();
  if (overlay && overlay.tableApiPreset !== undefined) {
    return overlay.tableApiPreset;
  }
  const { featurePresetTable, sections } = readActiveProfile();
  const stored = featurePresetTable || (typeof sections["tableApiPreset"] === "string" ? sections["tableApiPreset"] : "");
  if (!stored) return "";
  // The select options are keyed by preset NAME, but migration/template
  // imports persist featurePresetIds.table as a preset ID. Resolve an id
  // back to its display name so the dropdown can match the stored value;
  // the runtime resolver accepts both id and name either way.
  const bridge = getUiBridge();
  if (bridge) {
    try {
      const presets = bridge.runtime.services.settings.listApiPresets();
      const byId = presets.find((preset) => preset.id === stored);
      if (byId) return byId.name;
    } catch {
      // Fall through with the raw stored value.
    }
  }
  return stored;
}

function readTableEditLastPairOnly(): boolean {
  const overlay = readOverlay();
  if (overlay && overlay.tableEditLastPairOnly !== undefined) {
    return overlay.tableEditLastPairOnly;
  }
  const { sections } = readActiveProfile();
  return sections["tableEditLastPairOnly"] !== false;
}

function readDiscardUnauthorizedTableEditsEnabled(): boolean {
  const overlay = readOverlay();
  if (overlay && overlay.discardUnauthorizedTableEditsEnabled !== undefined) {
    return overlay.discardUnauthorizedTableEditsEnabled;
  }
  const { sections } = readActiveProfile();
  return sections["discardUnauthorizedTableEditsEnabled"] !== false;
}

function readNativeToolsEnabled(): boolean {
  const overlay = readOverlay();
  if (overlay && overlay.tableFillNativeToolsEnabled !== undefined) {
    return overlay.tableFillNativeToolsEnabled;
  }
  const { sections } = readActiveProfile();
  return sections["tableFillNativeToolsEnabled"] === true;
}

function readRulesRaw(kind: "extract" | "exclude"): { rules: unknown; legacyTags: string } {
  const overlay = readOverlay();
  const { sections } = readActiveProfile();
  if (kind === "extract") {
    const rules = overlay?.tableContextExtractRules ?? sections["tableContextExtractRules"];
    const legacyTags = typeof sections["tableContextExtractTags"] === "string"
      ? sections["tableContextExtractTags"]
      : "";
    return { rules, legacyTags };
  }
  const rules = overlay?.tableContextExcludeRules ?? sections["tableContextExcludeRules"];
  const legacyTags = typeof sections["tableContextExcludeTags"] === "string"
    ? sections["tableContextExcludeTags"]
    : "";
  return { rules, legacyTags };
}

function readCharCardPromptRaw(): unknown {
  const overlay = readOverlay();
  if (overlay && overlay.charCardPrompt !== undefined) {
    return overlay.charCardPrompt;
  }
  const { sections } = readActiveProfile();
  return sections["charCardPrompt"];
}

interface FormFillPatchInput {
  numbers?: Partial<Record<NumberSettingKey, number>>;
  tableApiPreset?: string;
  tableEditLastPairOnly?: boolean;
  discardUnauthorizedTableEditsEnabled?: boolean;
  tableFillNativeToolsEnabled?: boolean;
  tableContextExtractRules?: FormFillRulePair[];
  tableContextExcludeRules?: FormFillRulePair[];
  charCardPrompt?: FormFillPromptSegment[];
}

function applyOverlayPatch(runtime: object, patch: FormFillPatchInput): PendingFormFillOverlay {
  const existing = pendingOverlayByRuntime.get(runtime);
  const next: PendingFormFillOverlay = {
    numbers: { ...(existing?.numbers ?? {}), ...(patch.numbers ?? {}) },
    tableApiPreset: patch.tableApiPreset !== undefined ? patch.tableApiPreset : existing?.tableApiPreset,
    tableEditLastPairOnly:
      patch.tableEditLastPairOnly !== undefined
        ? patch.tableEditLastPairOnly
        : existing?.tableEditLastPairOnly,
    discardUnauthorizedTableEditsEnabled:
      patch.discardUnauthorizedTableEditsEnabled !== undefined
        ? patch.discardUnauthorizedTableEditsEnabled
        : existing?.discardUnauthorizedTableEditsEnabled,
    tableFillNativeToolsEnabled:
      patch.tableFillNativeToolsEnabled !== undefined
        ? patch.tableFillNativeToolsEnabled
        : existing?.tableFillNativeToolsEnabled,
    tableContextExtractRules:
      patch.tableContextExtractRules !== undefined
        ? patch.tableContextExtractRules
        : existing?.tableContextExtractRules,
    tableContextExcludeRules:
      patch.tableContextExcludeRules !== undefined
        ? patch.tableContextExcludeRules
        : existing?.tableContextExcludeRules,
    charCardPrompt:
      patch.charCardPrompt !== undefined ? patch.charCardPrompt : existing?.charCardPrompt,
  };
  pendingOverlayByRuntime.set(runtime, next);
  return next;
}

interface FormFillPatchCallbacks {
  /** Persistence failed (`withWrite` ok:false) or threw: roll back optimistic UI and surface the failure. */
  onFailure?: (message: string) => void;
  /** Persistence succeeded: only now may callers claim "已保存". */
  onSuccess?: () => void;
}

function writeFormFillPatch(
  patch: FormFillPatchInput,
  callbacks: FormFillPatchCallbacks = {},
): { ok: boolean; message?: string } {
  const bridge = getUiBridge();
  if (!bridge) {
    return { ok: false, message: "运行时未初始化，设置未保存。" };
  }
  const runtimeKey = bridge.runtime;
  const activeCode = bridge.runtime.services.settings.getActiveIsolationCode();
  const previousOverlay = pendingOverlayByRuntime.get(runtimeKey);
  const overlaySnapshot = applyOverlayPatch(runtimeKey, patch);
  const rollbackOverlay = (): void => {
    if (pendingOverlayByRuntime.get(runtimeKey) !== overlaySnapshot) return;
    if (previousOverlay) {
      pendingOverlayByRuntime.set(runtimeKey, previousOverlay);
    } else {
      pendingOverlayByRuntime.delete(runtimeKey);
    }
  };

  void bridge.runtime.services.settings
    .withWrite((draft) => {
      const profile = draft.profiles[activeCode];
      if (!profile) return;

      if (patch.numbers) {
        for (const [rawKey, value] of Object.entries(patch.numbers)) {
          if (value === undefined) continue;
          const key = rawKey as NumberSettingKey;
          switch (key) {
            case "autoUpdateThreshold":
              profile.autoFill.floorThreshold = value;
              break;
            case "autoUpdateFrequency":
              profile.autoFill.updateFrequency = value;
              break;
            case "updateBatchSize":
              profile.autoFill.batchSize = value;
              break;
            case "skipUpdateFloors":
              profile.autoFill.skipFloors = value;
              break;
            case "autoUpdateTokenThreshold":
              profile.autoFill.tokenThreshold = value;
              break;
            case "tableFillMinResponseLength":
              profile.autoFill.minResponseLength = value;
              // Legacy flat section key must never shadow the canonical
              // autoFill value for upgraded profiles.
              delete profile.sections["tableFillMinResponseLength"];
              break;
            default:
              profile.sections[key] = value;
              if (key === "retainRecentLayers") {
                // Canonical retain key is the top-level section; keep the
                // dataManagement mirror in sync in the same write.
                const dm = isPlainRecord(profile.sections["dataManagement"])
                  ? { ...(profile.sections["dataManagement"] as Record<string, unknown>) }
                  : {};
                dm["retainRecentLayers"] = value;
                profile.sections["dataManagement"] = dm;
              }
              break;
          }
        }
      }

      if (patch.tableApiPreset !== undefined) {
        const trimmed = patch.tableApiPreset;
        if (trimmed) {
          profile.featurePresetIds.table = trimmed;
        } else {
          delete profile.featurePresetIds.table;
        }
        profile.sections["tableApiPreset"] = trimmed;
      }

      if (patch.tableEditLastPairOnly !== undefined) {
        profile.sections["tableEditLastPairOnly"] = patch.tableEditLastPairOnly;
      }
      if (patch.discardUnauthorizedTableEditsEnabled !== undefined) {
        profile.sections["discardUnauthorizedTableEditsEnabled"] = patch.discardUnauthorizedTableEditsEnabled;
      }
      if (patch.tableFillNativeToolsEnabled !== undefined) {
        profile.sections["tableFillNativeToolsEnabled"] = patch.tableFillNativeToolsEnabled;
      }
      if (patch.tableContextExtractRules !== undefined) {
        profile.sections["tableContextExtractRules"] = clone(patch.tableContextExtractRules);
      }
      if (patch.tableContextExcludeRules !== undefined) {
        profile.sections["tableContextExcludeRules"] = clone(patch.tableContextExcludeRules);
      }
      if (patch.charCardPrompt !== undefined) {
        profile.sections["charCardPrompt"] = clone(patch.charCardPrompt);
      }
    })
    .then((result) => {
      if (!result.ok) {
        getUiLogger().warn("[useFormFillSettings] 保存填表设置失败:", result.error);
        rollbackOverlay();
        callbacks.onFailure?.(result.error ? `设置保存失败：${result.error}` : "设置保存失败。");
        return;
      }
      callbacks.onSuccess?.();
    })
    .catch((error: unknown) => {
      getUiLogger().warn("[useFormFillSettings] 保存填表设置异常:", error);
      rollbackOverlay();
      callbacks.onFailure?.(
        error instanceof Error ? `设置保存失败：${error.message}` : "设置保存失败。",
      );
    })
    .finally(() => {
      if (pendingOverlayByRuntime.get(runtimeKey) === overlaySnapshot) {
        pendingOverlayByRuntime.delete(runtimeKey);
      }
    });

  return { ok: true };
}

/** 按开关取两套默认提示词之一。toolEnabled 为 true 时主段切换为要求调用 table_sql 的工具版。 */
function currentDefaultPromptSegmentsFor(toolEnabled: boolean): FormFillPromptSegment[] {
  return normalizePromptSegments(
    buildTableFillDefaultPromptSegments(DEFAULT_CHAR_CARD_PROMPT, toolEnabled),
  );
}

function currentDefaultPromptSegments(): FormFillPromptSegment[] {
  // 正文/工具两套默认主段必须随填表工具开关对齐：开关关着时编辑器若展示要求调用
  // 工具的默认提示词，用户看到的与实际发出的不一致。
  return currentDefaultPromptSegmentsFor(readNativeToolsEnabled());
}

/**
 * 设置里持久化的提示词可能是「另一套开关状态」下的默认（用户开关前后保存过一次）。
 * 整份逐段指纹等于另一套默认时按当前开关归一，否则一律视为用户自定义。
 * 不归一会让开关开启后每次重载都误判「已自定义」，切换开关也不再跟随默认。
 * 只比对整份、不只看主段：只看主段会吞掉用户对 B 段/追加段的改写。
 */
function normalizeStoredPromptAgainstCurrentDefault(value: unknown): unknown {
  if (!Array.isArray(value) || value.length === 0) return value;
  const toolEnabled = readNativeToolsEnabled();
  const bodyDefaultFingerprint = JSON.stringify(
    preparePromptForSave(currentDefaultPromptSegmentsFor(false)),
  );
  const toolDefaultFingerprint = JSON.stringify(
    preparePromptForSave(currentDefaultPromptSegmentsFor(true)),
  );
  const storedFingerprint = JSON.stringify(preparePromptForSave(normalizePromptSegments(value)));
  const otherFingerprint = toolEnabled ? bodyDefaultFingerprint : toolDefaultFingerprint;
  return storedFingerprint === otherFingerprint
    ? currentDefaultPromptSegments()
    : value;
}

function currentPromptSource(): unknown {
  const value = readCharCardPromptRaw();
  if (!Array.isArray(value) || value.length === 0) return currentDefaultPromptSegments();
  return normalizeStoredPromptAgainstCurrentDefault(value);
}

function promptFingerprint(segments: FormFillPromptSegment[]): string {
  return JSON.stringify(preparePromptForSave(segments));
}

export function useFormFillSettings(): FormFillSettingsState {
  const toast = useToastStore();
  const values = ref<Record<NumberSettingKey, number>>({ ...FALLBACKS });
  const tableApiPreset = ref(readTableApiPreset());
  const tableEditLastPairOnly = ref(readTableEditLastPairOnly());
  const discardUnauthorizedTableEditsEnabled = ref(readDiscardUnauthorizedTableEditsEnabled());
  const nativeToolsEnabled = ref(readNativeToolsEnabled());
  const extractRules = ref<FormFillRulePair[]>([]);
  const excludeRules = ref<FormFillRulePair[]>([]);
  const promptSegments = ref<FormFillPromptSegment[]>([]);
  const message = ref<FormFillMessage | null>(null);
  const promptDirty = ref(false);

  const numberFields = computed<FormFillNumberField[]>(() =>
    NUMBER_FIELD_META.map((meta) => ({
      ...meta,
      value: values.value[meta.key],
    })),
  );
  // Depend on the reactive nativeToolsEnabled ref (not the non-reactive
  // profile read) so toggling/saving off the tool switch immediately
  // re-evaluates the default-vs-custom badge against the right default set.
  const promptTemplateMode = computed<"default" | "custom">(() =>
    promptFingerprint(promptSegments.value) ===
    promptFingerprint(currentDefaultPromptSegmentsFor(nativeToolsEnabled.value))
      ? "default"
      : "custom",
  );
  const nativeToolsLockedReason = computed<string>(() => {
    if (promptTemplateMode.value === "default") return "";
    // 只锁「开启」方向：已开启时必须允许用户关掉，否则改写过提示词就会卡在
    // 「开着工具但改不了提示词、也关不掉工具」的死角。
    return nativeToolsEnabled.value
      ? "提示词已自定义，可关闭本开关；如需开启，请在「表格」页载入默认提示词并保存。"
      : "提示词已自定义，开关不可用；如需开启，请在「表格」页载入默认提示词并保存。";
  });
  const nativeToolsDisabled = computed<boolean>(
    () => promptTemplateMode.value !== "default" && nativeToolsEnabled.value !== true,
  );

  function refresh(): void {
    const nextValues = { ...FALLBACKS } as Record<NumberSettingKey, number>;
    for (const key of Object.keys(FALLBACKS) as NumberSettingKey[]) {
      nextValues[key] = normalizeNumber(key, readNumberRaw(key));
    }
    values.value = nextValues;
    tableApiPreset.value = readTableApiPreset();
    tableEditLastPairOnly.value = readTableEditLastPairOnly();
    discardUnauthorizedTableEditsEnabled.value = readDiscardUnauthorizedTableEditsEnabled();
    nativeToolsEnabled.value = readNativeToolsEnabled();
    const extractRaw = readRulesRaw("extract");
    extractRules.value = normalizeRules(extractRaw.rules, extractRaw.legacyTags, "extract");
    const excludeRaw = readRulesRaw("exclude");
    excludeRules.value = normalizeRules(excludeRaw.rules, excludeRaw.legacyTags, "exclude");
    // 提示词是全局设置；切聊天等页面级 refresh 不得把未保存的编辑换回已保存版本
    // （dirty 被清零后关闭守卫也会失效）。放弃编辑走 resetPrompt / 关闭页面。
    if (!promptDirty.value) {
      promptSegments.value = normalizePromptSegments(currentPromptSource());
    }
  }

  function setTableApiPreset(value: string): boolean {
    const normalized = String(value || "");
    const previous = tableApiPreset.value;
    const result = writeFormFillPatch(
      { tableApiPreset: normalized },
      {
        onFailure: (text) => {
          tableApiPreset.value = previous;
          message.value = { kind: "error", text, scope: "settings" };
          toast.error(text, { muteable: false });
        },
      },
    );
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "API 预设更新失败。", scope: "settings" };
      return false;
    }
    tableApiPreset.value = normalized;
    message.value = null;
    return true;
  }

  function setNumber(key: NumberSettingKey, rawValue: number | string): void {
    const normalized = normalizeNumber(key, rawValue);
    const previous = values.value[key];
    const result = writeFormFillPatch(
      { numbers: { [key]: normalized } },
      {
        onFailure: (text) => {
          values.value = { ...values.value, [key]: previous };
          message.value = { kind: "error", text, scope: "settings" };
          toast.error(text, { muteable: false });
        },
      },
    );
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "设置保存失败。", scope: "settings" };
      return;
    }
    values.value = { ...values.value, [key]: normalized };
    message.value = null;
  }

  function setNumbers(
    patch: Partial<Record<NumberSettingKey, number | string>>,
  ): void {
    const nextValues = { ...values.value };
    const normalizedPatch: Partial<Record<NumberSettingKey, number>> = {};
    for (const key of Object.keys(patch) as NumberSettingKey[]) {
      const normalized = normalizeNumber(key, patch[key]);
      nextValues[key] = normalized;
      normalizedPatch[key] = normalized;
    }
    const previousValues = values.value;
    const result = writeFormFillPatch(
      { numbers: normalizedPatch },
      {
        onFailure: (text) => {
          values.value = previousValues;
          message.value = { kind: "error", text, scope: "settings" };
          toast.error(text, { muteable: false });
        },
      },
    );
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "设置保存失败。", scope: "settings" };
      return;
    }
    values.value = nextValues;
    message.value = null;
  }

  function setTableEditLastPairOnly(value: boolean): void {
    const next = Boolean(value);
    const previous = tableEditLastPairOnly.value;
    tableEditLastPairOnly.value = next;
    writeFormFillPatch(
      { tableEditLastPairOnly: next },
      {
        onFailure: (text) => {
          tableEditLastPairOnly.value = previous;
          message.value = { kind: "error", text, scope: "settings" };
          toast.error(text, { muteable: false });
        },
      },
    );
    message.value = null;
  }

  function setDiscardUnauthorizedTableEditsEnabled(value: boolean): void {
    const next = Boolean(value);
    const previous = discardUnauthorizedTableEditsEnabled.value;
    discardUnauthorizedTableEditsEnabled.value = next;
    writeFormFillPatch(
      { discardUnauthorizedTableEditsEnabled: next },
      {
        onFailure: (text) => {
          discardUnauthorizedTableEditsEnabled.value = previous;
          message.value = { kind: "error", text, scope: "settings" };
          toast.error(text, { muteable: false });
        },
      },
    );
    message.value = null;
  }

  function setNativeToolsEnabled(value: boolean): void {
    // 提示词已自定义时不允许「开启」：自定义主段不会被工具版覆盖，等于要求模型调用
    // 一个用户提示词里没提的东西。关闭方向不拦——否则「开着工具 + 改写过提示词」
    // 会变成既改不了提示词也关不掉工具的死角。UI 已置灰，这里再挡程序化调用。
    if (value === true && nativeToolsDisabled.value) {
      message.value = { kind: "warning", text: nativeToolsLockedReason.value, scope: "settings" };
      return;
    }
    // 先按切换前的默认判定是否仍是默认提示词，再改开关：比对基准变了就判不准。
    const wasDefault = promptTemplateMode.value === "default";
    const previous = nativeToolsEnabled.value;
    const previousSegments = promptSegments.value;
    const previousDirty = promptDirty.value;
    const next = value === true;
    // 仍用默认提示词时，把目标开关对应的默认主段直接算出并随本次 patch 一起
    // 落盘（按 `next` 取默认，不依赖写入后的 overlay 回读）；用户改写过的
    // 提示词原样保留。落盘形态与 savePrompt 一致：工具版默认主段不得写进
    // charCardPrompt，故开启方向持久化为正文版默认主段，编辑器仍展示工具版。
    const nextSegments = wasDefault
      ? currentDefaultPromptSegmentsFor(next)
      : previousSegments;
    const patch: FormFillPatchInput = { tableFillNativeToolsEnabled: next };
    if (wasDefault) {
      const prepared = preparePromptForSave(nextSegments);
      let persistedSegments = prepared;
      if (next) {
        const bodyDefaultMain = currentDefaultPromptSegmentsFor(false).find(
          (segment: FormFillPromptSegment) => segment.mainSlot === "A" || segment.isMain,
        );
        const toolDefaultMain = currentDefaultPromptSegmentsFor(true).find(
          (segment: FormFillPromptSegment) => segment.mainSlot === "A" || segment.isMain,
        );
        const mainIndex = prepared.findIndex(
          (segment: FormFillPromptSegment) => segment.mainSlot === "A" || segment.isMain,
        );
        const mainSegment = mainIndex >= 0 ? prepared[mainIndex] : undefined;
        if (
          bodyDefaultMain
          && toolDefaultMain
          && mainSegment
          && mainSegment.content === String(toolDefaultMain.content ?? "")
        ) {
          persistedSegments = prepared.map((segment, index) =>
            index === mainIndex ? { ...bodyDefaultMain } : segment,
          );
        }
      }
      patch.charCardPrompt = clone(persistedSegments);
    }
    const result = writeFormFillPatch(patch, {
      onFailure: (text) => {
        nativeToolsEnabled.value = previous;
        if (wasDefault) {
          promptSegments.value = previousSegments;
          promptDirty.value = previousDirty;
        }
        message.value = { kind: "error", text, scope: "settings" };
        toast.error(text, { muteable: false });
      },
    });
    // Synchronous failure (e.g. no bridge) never reaches onFailure: roll
    // back before applying anything and report instead of claiming success.
    if (!result.ok) {
      nativeToolsEnabled.value = previous;
      promptSegments.value = previousSegments;
      promptDirty.value = previousDirty;
      message.value = { kind: "error", text: result.message || "设置保存失败。", scope: "settings" };
      return;
    }
    nativeToolsEnabled.value = next;
    if (wasDefault) {
      promptSegments.value = nextSegments;
      promptDirty.value = false;
    }
    message.value = null;
  }

  function setExtractRules(rules: FormFillRulePair[]): void {
    const previous = extractRules.value;
    extractRules.value = coerceRulePairs(rules);
    const normalized = normalizeRules(extractRules.value, "", "extract");
    const result = writeFormFillPatch(
      { tableContextExtractRules: normalized },
      {
        onFailure: (text) => {
          extractRules.value = previous;
          message.value = { kind: "error", text, scope: "settings" };
          toast.error(text, { muteable: false });
        },
      },
    );
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "规则保存失败。", scope: "settings" };
      return;
    }
    message.value = null;
  }

  function setExcludeRules(rules: FormFillRulePair[]): void {
    const previous = excludeRules.value;
    excludeRules.value = coerceRulePairs(rules);
    const normalized = normalizeRules(excludeRules.value, "", "exclude");
    const result = writeFormFillPatch(
      { tableContextExcludeRules: normalized },
      {
        onFailure: (text) => {
          excludeRules.value = previous;
          message.value = { kind: "error", text, scope: "settings" };
          toast.error(text, { muteable: false });
        },
      },
    );
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "规则保存失败。", scope: "settings" };
      return;
    }
    message.value = null;
  }

  function addPromptSegment(position: "top" | "bottom"): void {
    const seg: FormFillPromptSegment = {
      role: "USER",
      content: "",
      deletable: true,
      mainSlot: "",
    };
    const next = promptSegments.value.slice();
    if (position === "top") next.unshift(seg);
    else next.push(seg);
    promptSegments.value = next;
    promptDirty.value = true;
  }

  function deletePromptSegment(index: number): void {
    const target = promptSegments.value[index];
    if (!target || target.deletable === false) return;
    const next = promptSegments.value.slice();
    next.splice(index, 1);
    promptSegments.value = next;
    promptDirty.value = true;
  }

  function updatePromptSegment(
    index: number,
    patch: Partial<FormFillPromptSegment>,
  ): void {
    if (!promptSegments.value[index]) return;
    const next = promptSegments.value.map(
      (seg: FormFillPromptSegment, i: number): FormFillPromptSegment => {
        if (i !== index) {
          if (
            (patch.mainSlot === "A" || patch.mainSlot === "B") &&
            seg.mainSlot === patch.mainSlot
          ) {
            return {
              ...seg,
              mainSlot: "",
              isMain: false,
              isMain2: false,
              deletable: true,
            };
          }
          return { ...seg };
        }
        const updated = { ...seg, ...patch };
        if (updated.mainSlot === "A" || updated.mainSlot === "B") {
          updated.deletable = false;
          updated.isMain = updated.mainSlot === "A";
          updated.isMain2 = updated.mainSlot === "B";
        } else {
          updated.mainSlot = "";
          updated.isMain = false;
          updated.isMain2 = false;
          updated.deletable = true;
        }
        return normalizePromptSegment(updated);
      },
    );
    promptSegments.value = ensureUniqueSlots(next);
    promptDirty.value = true;
  }

  function savePrompt(): void {
    // 工具版默认主段不得落进设置：运行时只在开关开启时按 mainSlot A 替换主段，
    // 一旦把「必须调用 table_sql」写进 charCardPrompt，关掉开关后提示词仍在要求
    // 调用未挂载的工具 → 填表退化。用户在工具版下改写过主段则原样保留（用户负责）。
    const prepared = preparePromptForSave(promptSegments.value);
    let bufferAfterSave = prepared;
    const bodyDefaultMain = currentDefaultPromptSegmentsFor(false).find(
      (segment: FormFillPromptSegment) => segment.mainSlot === "A" || segment.isMain,
    );
    const toolDefaultMain = currentDefaultPromptSegmentsFor(true).find(
      (segment: FormFillPromptSegment) => segment.mainSlot === "A" || segment.isMain,
    );
    const mainIndex = prepared.findIndex(
      (segment: FormFillPromptSegment) => segment.mainSlot === "A" || segment.isMain,
    );
    const mainSegment = mainIndex >= 0 ? prepared[mainIndex] : undefined;
    if (
      bodyDefaultMain
      && toolDefaultMain
      && mainSegment
      && mainSegment.content === String(toolDefaultMain.content ?? "")
    ) {
      const persisted = prepared.map((segment, index) =>
        index === mainIndex ? { ...bodyDefaultMain } : segment,
      );
      bufferAfterSave = prepared.map((segment, index) =>
        index === mainIndex ? { ...toolDefaultMain } : { ...segment },
      );
      prepared.length = 0;
      prepared.push(...persisted);
    }
    const result = writeFormFillPatch(
      { charCardPrompt: clone(prepared) },
      {
        onSuccess: () => {
          toast.success("提示词已保存");
        },
        onFailure: (text) => {
          // Keep the user's edits dirty and visible; never claim 已保存.
          promptDirty.value = true;
          message.value = { kind: "error", text, scope: "prompt" };
          toast.error(text, { muteable: false });
        },
      },
    );
    if (!result.ok) {
      message.value = { kind: "error", text: result.message || "提示词保存失败。", scope: "prompt" };
      return;
    }
    promptSegments.value = bufferAfterSave;
    promptDirty.value = false;
    // 自定义提示词与工具提交互斥（自定义主段不会被工具版覆盖）。保存自定义提示词时
    // 直接把开关落到关闭，避免出现「开关还开着却灰了」的自相矛盾状态。
    if (
      nativeToolsEnabled.value
      && readNativeToolsEnabled()
      && promptTemplateMode.value !== "default"
    ) {
      nativeToolsEnabled.value = false;
      writeFormFillPatch(
        { tableFillNativeToolsEnabled: false },
        {
          onFailure: (text) => {
            nativeToolsEnabled.value = true;
            message.value = { kind: "error", text, scope: "settings" };
            toast.error(text, { muteable: false });
          },
        },
      );
      // Tools are now off: if the editor still shows the tool-default main
      // segment, renormalize it to the body default that was persisted so
      // the editor, badge and runtime agree without a page refresh.
      if (bodyDefaultMain && toolDefaultMain && mainIndex >= 0) {
        const shownMain = promptSegments.value[mainIndex];
        if (shownMain && shownMain.content === String(toolDefaultMain.content ?? "")) {
          promptSegments.value = promptSegments.value.map((segment, index) =>
            index === mainIndex ? { ...bodyDefaultMain } : segment,
          );
        }
      }
    }
    message.value = null;
  }

  function resetPrompt(): void {
    promptSegments.value = currentDefaultPromptSegments();
    promptDirty.value = true;
    message.value = {
      kind: "warning",
      text: "已载入当前存储模式默认提示词，保存后生效。",
      scope: "prompt",
    };
  }

  async function importPromptFile(file: File): Promise<void> {
    try {
      const parsed: unknown = JSON.parse(await file.text());
      if (!Array.isArray(parsed)) throw new Error("提示词 JSON 必须是数组。");
      promptSegments.value = normalizePromptSegments(parsed);
      promptDirty.value = true;
      message.value = null;
      toast.success("提示词 JSON 已载入，保存后生效");
    } catch (error: unknown) {
      const text = error instanceof Error ? error.message : "提示词 JSON 读取失败。";
      message.value = {
        kind: "error",
        text: text || "提示词 JSON 读取失败。",
        scope: "prompt",
      };
    }
  }

  function exportPrompt(): void {
    try {
      downloadJsonToHost_ACU("acu-form-fill-prompt.json", preparePromptForSave(promptSegments.value));
      message.value = null;
      toast.success("提示词 JSON 已导出");
    } catch (error: unknown) {
      const text = error instanceof Error ? error.message : "提示词导出失败。";
      message.value = {
        kind: "error",
        text: text || "提示词导出失败。",
        scope: "prompt",
      };
    }
  }

  refresh();

  return {
    numberFields,
    tableApiPreset,
    tableEditLastPairOnly,
    discardUnauthorizedTableEditsEnabled,
    nativeToolsEnabled,
    extractRules,
    excludeRules,
    promptSegments,
    promptTemplateMode,
    nativeToolsLockedReason,
    nativeToolsDisabled,
    message,
    promptDirty,
    refresh,
    setTableApiPreset,
    setNumber,
    setNumbers,
    setTableEditLastPairOnly,
    setDiscardUnauthorizedTableEditsEnabled,
    setNativeToolsEnabled,
    setExtractRules,
    setExcludeRules,
    addPromptSegment,
    deletePromptSegment,
    updatePromptSegment,
    savePrompt,
    resetPrompt,
    importPromptFile,
    exportPrompt,
  };
}
