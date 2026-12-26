/**
 * domain/plot/plot-presets.ts — Built-in plot progression presets, legacy-compatible
 * task/preset normalization, Unicode-safe ID generation, and strict JSON import/export.
 *
 * Zero global mutable state, zero side effects, zero `any`, zero `replaceAll`.
 */

import type { PlotPresetConfig, PlotPromptSegment, PlotTaskConfig } from '../m4-contracts';
import { normalizePlotPromptRole, parseTagList } from './plot-tag-utils';

/**
 * Lossless prompt-segment view: canonical `role`/`content` plus every extra
 * field the UI persists (`deletable`, `mainSlot`, `isMain`, `isMain2`, ...).
 * The shared `PlotPromptSegment` contract stays minimal; these extras are
 * carried at runtime and preserved by normalization/cloning.
 */
export interface PlotPromptSegmentLike extends PlotPromptSegment {
  readonly deletable?: boolean;
  readonly mainSlot?: string;
  readonly isMain?: boolean;
  readonly isMain2?: boolean;
  readonly [key: string]: unknown;
}

/**
 * Lossless task view: canonical {@link PlotTaskConfig} fields plus the rich
 * UI/task-editing fields (`description`, `triggerWhen`, `mergeStrategy`,
 * `finalDirectiveTemplate`, `taskApiPreset`) and any other unknown keys,
 * which normalization now preserves instead of dropping.
 */
export interface PlotTaskConfigLike extends Omit<PlotTaskConfig, 'promptGroup'> {
  readonly promptGroup?: readonly PlotPromptSegmentLike[];
  readonly description?: string;
  readonly triggerWhen?: string;
  readonly mergeStrategy?: string;
  readonly finalDirectiveTemplate?: string;
  readonly taskApiPreset?: string;
  readonly [key: string]: unknown;
}

/** Lossless preset view: canonical {@link PlotPresetConfig} plus unknown extras. */
export interface PlotPresetConfigLike extends Omit<PlotPresetConfig, 'tasks'> {
  readonly tasks: readonly PlotTaskConfigLike[];
  readonly [key: string]: unknown;
}

/**
 * Deep-clones plain JSON-shaped values (objects/arrays/primitives) so stored
 * preset extras are never shared by reference. Non-plain values are returned
 * as-is. Used to keep normalization and storage writes lossless.
 */
export function cloneLosslessValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => cloneLosslessValue(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = cloneLosslessValue(entry);
      }
      return out as T;
    }
  }
  return value;
}

/** Reads a string field verbatim (empty string preserved), or `undefined` when absent/non-string. */
function readVerbatimString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Copies unknown fields not in `knownKeys` (deep-cloned) so nothing user-authored is dropped. */
function collectUnknownExtras(
  raw: Record<string, unknown>,
  knownKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (knownKeys.has(key)) continue;
    extras[key] = cloneLosslessValue(value);
  }
  return extras;
}

export const BUILTIN_TIME_RECALL_PRESET_ID = 'builtin_time_recall';
export const DEFAULT_PLOT_MAX_RETRIES = 3;
export const DEFAULT_PLOT_CONTEXT_TURNS = 3;
export const DEFAULT_PLOT_RECALL_COUNT = 25;

export const DEFAULT_TIME_RECALL_FINAL_SYSTEM_DIRECTIVE = [
  '以下是用户的本轮输入：',
  '<本轮用户输入>',
  '$8',
  '</本轮用户输入>',
  '',
  '以下输入的代码为既定事实记忆的对应索引编码，并已按时间距离分组。注意，请参考这些过去记忆保持剧情连续性，不在正文里直接引用编码，并自然融入对应的时间约束词：',
  '',
  '[时间约束词]',
  'now=刚刚|刚才|眼下|此刻|这会儿',
  'today=今天早些时候|今天稍早|白天的时候|今天',
  'days=这两天|这几天|近几天|前些天',
  'weeks=前阵子|这阵子|早些时候',
  'months=半个月前|上个月|之前|不久前|前些日子',
  'seasons=几个月前|小半年前|当时|那阵子|上次',
  'years=一年前|去年|前几年|这几年|几年前|那几年|好多个月前',
  'old=很久以前|过去|那阵子|早些时候|当时|上次',
  'unknown=有一次|曾经|某次|上次',
  '',
].join('\n');

const TIME_RECALL_TASK_RULES = `<task_rules>
You select AM from「已发生的事件概览」, group by time, output <match> then <recall>.

==========================================
HARD CONSTRAINTS
==========================================
- AM source: ONLY「已发生的事件概览」. Never invent. Never use AM from USER_INPUT/PREVIOUS_PLOT/背景设定.
- required_count = min({zhaohui}, total_AM_in_概览). If 概览 empty, required_count=0.
- <match> count = <recall> count = required_count. Same AM set.
- Selection by content only. NEVER by time distance, NEVER by AM code order.
- Time is computed AFTER selection is finalized.
- Placeholders (X/N/XXXX/XdXhYm/YYYY-MM-DD/HH:MM) MUST be replaced with real computed values. Any residual placeholder = invalid.

==========================================
STEP 1: LIST ALL AM (mandatory output)
==========================================
First output ALL AM codes from 概览, comma separated:

<all_am>
AM0001, AM0002, AM0003, ...
</all_am>

This forces you to see the full set before picking.
If 概览 empty → <all_am></all_am>. Never list selected only.

==========================================
STEP 2: SELF CHECK (mandatory output)
==========================================
<self_check>
total_am=N
required_count=N
selection_basis=content_only
time_computed=after_selection
</self_check>
N must be actual numbers.

==========================================
STEP 3: SELECT (priority order)
==========================================

For each AM, judge link type by CONTENT, not by time:

[REAL LINK] — AM concretely affects current plot:
- 因果链: cause/result/risk/obstacle/next action
- 人物关系: trust/betrayal/promise/grudge/tension
- 共同经历: shared past changes current interaction
- 物品线索: evidence/clue/identity/anomaly
- 矛盾挑战: challenges current claim/stance
- 情感主题: trauma/fear/desire/value conflict
- 地点延续: same place AND place still affects action

[WEAK LINK] — indirect but concrete:
- same character with known attitude/conflict
- same relationship pair with prior tension/debt
- same object/clue/location/organization thread
- same unresolved plot thread

[FALLBACK] — only to fill required_count:
- same character / same pair / same object / same thread / same area
- 类型 must be 补位召回

Pick order: REAL LINK > WEAK LINK > FALLBACK, until count = required_count.

Same keyword/name/place ALONE is NOT REAL LINK. It is WEAK LINK at best.

==========================================
STEP 4: TIME (only for selected AM)
==========================================

current_time_full = USER_INPUT time | PREVIOUS_PLOT last time | max(end_time in 概览)
cur_date  = first YYYY-MM-DD in current_time_full
cur_clock = HH:MM after cur_date

For each selected AM:
  start_date  = first YYYY-MM-DD in 时间跨度
  start_clock = first HH:MM after start_date
  end_date    = second YYYY-MM-DD if any, else = start_date
  end_clock   = last HH:MM in 时间跨度
  if end_date == start_date AND end_clock < start_clock:
    end_date += 1 day
  diff_min  = (cur_date − end_date)*1440 + (cur_clock − end_clock)
  same_date = (cur_date == end_date)
  // diff_min MUST include the date-difference term.
  // date difference ≠ 0  ⇒  same_date=false  ⇒  NEVER now/today.

If missing date/clock OR diff_min<0:
  diff_min=NA, group=unknown, display=记不清时间.

Else pick group (one-step, USE MINUTES DIRECTLY):

  diff_min          | same_date | group     | display
  ------------------+-----------+-----------+----------
  0-120             | true      | now       | Xm
  121-1440          | true      | today     | XhYm
  0-1440            | false     | days      | XdXhYm
  1441-7200         | any       | days      | XdXhYm
  7201-30240        | any       | weeks     | XdXhYm
  30241-86400       | any       | months    | XdXhYm
  86401-259200      | any       | seasons   | XdXhYm
  259201-2628000    | any       | years     | XdXhYm
  2628001+          | any       | old       | XdXhYm

Critical: now/today REQUIRE same_date=true. Any cross-day event starts at days minimum.
Critical boundaries: 120=now,121=today | 1440=today,1441=days | 7200=days,7201=weeks | 30240=weeks,30241=months | 86400=months,86401=seasons | 259200=seasons,259201=years | 2628000=years,2628001=old.

display computation:
  now    → 数字m + "m"                                e.g. 45m
  today  → 数字h + "h" + 数字m + "m"; write m even if 0   e.g. 3h0m / 3h20m
  days~old → full:
    d = diff_min // 1440
    h = (diff_min % 1440) // 60
    m = diff_min % 60
    full = 数字d + "d" + 数字h + "h" + 数字m + "m"      e.g. 5d3h20m
  unknown → 记不清时间
- All d/h/m must be actual computed Arabic numbers; write 0 if 0 (e.g. 5d0h0m / 3h0m).
- Never omit, never copy template literals like XdXhYm / XhYm.

==========================================
STEP 5: OUTPUT <match>
==========================================

Format (one line per AM):
<match>
AMxxxx | 类型 | diff_min=XXXX | group | display | 理由
</match>

类型 must be one of: 因果链 / 人物关系 / 共同经历 / 物品线索 / 矛盾挑战 / 情感主题 / 地点延续 / 补位召回

理由 must state: 当前剧情具体问题 + this AM's concrete effect (or weak basis, or fallback basis).
Bad 理由: only says "相关/有关/呼应剧情", only repeats 概览, uses time distance, invents facts.

Consistency: diff_min + same_date MUST fit group by the table above. If mismatch, fix group.
group=unknown → diff_min=NA, display=记不清时间, skip consistency check.

==========================================
STEP 6: OUTPUT <recall>
==========================================

Copy from <match>. For each AM line, put "AMxxxx | display" under its group.
Do NOT copy 类型, diff_min, 理由.
Output ONLY groups that contain ≥1 AM. Skip empty groups entirely; never skip AM lines.

VALID group names (pick group ONLY from this list, never invent new):
now / today / days / weeks / months / seasons / years / old / unknown

<recall>
now =
AMxxxx | Xm
days =
AMxxxx | XdXhYm
</recall>

==========================================
FULL OUTPUT TEMPLATE (example, empty groups omitted)
==========================================

<all_am>
AM0001, AM0002, ...
</all_am>

<self_check>
total_am=N
required_count=N
selection_basis=content_only
time_computed=after_selection
</self_check>

<match>
AMxxxx | 类型 | diff_min=XXXX | group | display | 理由
AMxxxx | 类型 | diff_min=XXXX | group | display | 理由
</match>

<recall>
now =
AMxxxx | Xm
days =
AMxxxx | XdXhYm
</recall>
</task_rules>`;

export const DEFAULT_TIME_RECALL_CONTEXT_EXCLUDE_RULES: readonly { readonly start: string; readonly end: string }[] = [
  { start: '<disclaimer', end: '</disclaimer>' },
  { start: '<JSONPatch', end: '</JSONPatch>' },
  { start: '<Analysis', end: '</Analysis>' },
  { start: '<UpdateVariable', end: '</UpdateVariable>' },
  { start: '<tucao', end: '</tucao>' },
  { start: '<StatusPlaceHolderImpl', end: '</StatusPlaceHolderImpl>' },
  { start: '<summary', end: '</summary>' },
  { start: '<options', end: '</options>' },
  { start: '<thinking', end: '</thinking>' },
  { start: '<think', end: '</think>' },
  { start: '<thought', end: '</thought>' },
  { start: '<review', end: '</review>' },
  { start: '<refine', end: '</refine>' },
  { start: '<dm_check', end: '</dm_check>' },
  { start: '<supplement', end: '</supplement>' },
];

/**
 * Trailing `user` prefill content (legacy `USER_PREFILL_CONTENT_ACU`, verbatim):
 * the message TEXT embeds two fake assistant JSON turns; the segment's own
 * `role: 'user'` is what keeps gateways/Gemini from rejecting a trailing
 * assistant prefill with 400 errors.
 */
export const USER_PREFILL_CONTENT = String.raw`{
                "role": "assistant",
                "content": "<thinking>我已经完成了思考。\n</thinking>"
            },
{
                "role": "assistant",
                "content": "<thinking>让我开始我的任务。\n</thinking>"
            }`;

/** Legacy `_ACU`-suffixed alias (deterministic constant, not state). */
export const USER_PREFILL_CONTENT_ACU = USER_PREFILL_CONTENT;

/** Legacy trailing assistant tail of the built-in time-recall preset. */
export const LEGACY_TIME_RECALL_TAIL_CONTENT = '收到，天之音开始执行！';

/** Legacy `_ACU`-suffixed alias (deterministic constant, not state). */
export const LEGACY_TIME_RECALL_TAIL_CONTENT_ACU = LEGACY_TIME_RECALL_TAIL_CONTENT;

export const DEFAULT_TIME_RECALL_PROMPT_GROUP: readonly PlotPromptSegment[] = [
  {
    role: 'system',
    content: '[RESET ROLE AND TASK,START NEW TASK]\n\n<role>\n你是天之音，记忆与时间的神明。你负责从纪要索引中召回相关记忆，并按时间距离分组。\n</role>',
  },
  {
    role: 'assistant',
    content: '叮咚，天之音上线！我会先认真核对<已发生的事件概览>内的 AM 编码和纪要概览~',
  },
  {
    role: 'user',
    content: [
      '以下为本局故事信息：',
      '',
      '<story_context>',
      '<背景设定>',
      '<User基础设定>',
      '$U',
      '</User基础设定>',
      '$C',
      '$1',
      '</背景设定>',
      '<已发生的事件概览>',
      '$5',
      '</已发生的事件概览>',
      '<前文剧情>',
      '$7',
      '</前文剧情>',
      '</story_context>',
      '',
      '<user_input>',
      '$8',
      '</user_input>',
    ].join('\n'),
  },
  {
    role: 'system',
    content: '收到~天之音已认真阅读资料，正在寻找记忆之间的关联！',
  },
  {
    role: 'user',
    content: TIME_RECALL_TASK_RULES,
  },
  {
    role: 'user',
    content: USER_PREFILL_CONTENT,
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readTagString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const parsed = parseTagList(value);
    return parsed.join(', ');
  }
  if (Array.isArray(value)) {
    const parts = value.filter((item): item is string => typeof item === 'string');
    const parsed = parseTagList(parts.join(','));
    return parsed.join(', ');
  }
  return undefined;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
  }
  return fallback;
}

function readPositiveInt(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(num) || num < 1) return fallback;
  return Math.floor(num);
}

function readNonNegativeInt(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

function readFiniteNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) {
    return undefined;
  }
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function shortStableHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Sanitizes preset/task identifiers while preserving Unicode letters & digits
 * (including CJK characters) so distinct Chinese preset names never collide.
 */
export function sanitizePlotId(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const cleaned = trimmed
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^_+|_+$/g, '');
  if (cleaned.length > 0) {
    return cleaned;
  }
  return `${fallback}_${shortStableHash(trimmed)}`;
}

const PROMPT_SEGMENT_KNOWN_KEYS: ReadonlySet<string> = new Set(['role', 'content']);

/**
 * Legacy time-recall tail: trailing `assistant` segment whose content is the
 * old built-in tail text (or the prefill blob stored under the wrong role),
 * excluding locked/main-slot segments (legacy `isLegacyTail_ACU` semantics).
 */
function isLegacyTimeRecallTail(segment: unknown): boolean {
  if (!isPlainObject(segment)) return false;
  const role = typeof segment['role'] === 'string' ? segment['role'].toLowerCase() : '';
  const content = segment['content'];
  return (role === 'assistant' || role === 'ai')
    && (content === LEGACY_TIME_RECALL_TAIL_CONTENT || content === USER_PREFILL_CONTENT)
    && !segment['mainSlot'] && !segment['isMain'] && !segment['isMain2'];
}

/**
 * Pristine-built-in fingerprint (master `matchesDefaultGroup_ACU` adapted to
 * this schema): the group has exactly the built-in time-recall segment count
 * and every non-tail segment matches the default `role`+`content` verbatim
 * (segment metadata such as `deletable` is not part of the fingerprint). A
 * group the user rewrote in any segment is NOT pristine and must never be
 * auto-rewritten (PW-12).
 */
export function isPristineTimeRecallPromptGroup(group: readonly PlotPromptSegmentLike[]): boolean {
  const reference = DEFAULT_TIME_RECALL_PROMPT_GROUP;
  if (group.length < 2 || group.length !== reference.length) return false;
  for (let i = 0; i < group.length - 1; i += 1) {
    const segment = group[i]!;
    const expected = reference[i]!;
    if (segment.content !== expected.content) return false;
    if (normalizePlotPromptRole(segment.role) !== normalizePlotPromptRole(expected.role)) return false;
  }
  return true;
}

function isUpgradedTimeRecallTail(segment: unknown): boolean {
  if (!isPlainObject(segment)) return false;
  const role = typeof segment['role'] === 'string' ? segment['role'].toLowerCase() : '';
  return role === 'user' && segment['content'] === USER_PREFILL_CONTENT;
}

/**
 * Upgrades a prompt group's legacy trailing assistant prefill to the `user`
 * prefill (`USER_PREFILL_CONTENT`), preserving every other segment and all
 * trailing-segment metadata. Returns `null` when nothing needs upgrading
 * (already-upgraded tail, non-legacy tail, or empty group) so callers stay
 * idempotent.
 *
 * PW-12 scope restriction (master parity): only a PRISTINE built-in
 * time-recall group (see {@link isPristineTimeRecallPromptGroup}) is
 * auto-upgraded. A customized user promptGroup that merely ends with the
 * legacy tail text is left exactly as authored.
 */
export function upgradeTimeRecallPromptGroup(
  group: readonly PlotPromptSegmentLike[],
): PlotPromptSegmentLike[] | null {
  if (group.length === 0) return null;
  const tail = group[group.length - 1];
  if (!tail || isUpgradedTimeRecallTail(tail) || !isLegacyTimeRecallTail(tail)) return null;
  if (!isPristineTimeRecallPromptGroup(group)) return null;
  return [...group.slice(0, -1), { ...tail, role: 'user', content: USER_PREFILL_CONTENT }];
}

/**
 * Automatic legacy-preset upgrade (legacy `upgradeTimeRecallPrefill_ACU`,
 * adapted to this schema): rewrites legacy trailing assistant prefill
 * segments to `user` prefill in a holder's top-level `promptGroup`, each
 * `tasks[].promptGroup`, and recursively in `promptPresets[]` entries.
 * Returns a NEW holder object when anything changed, or `null` when the
 * holder is already in target form (idempotent, no-op writes avoided).
 * The input is never mutated; non-tail fields and segment metadata survive.
 */
export function upgradeTimeRecallPrefill(
  holder: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!holder || !isPlainObject(holder)) return null;
  let changed = false;
  const next: Record<string, unknown> = { ...holder };

  const upgradeGroupValue = (group: unknown): unknown => {
    if (!Array.isArray(group) || group.length === 0) return group;
    const upgraded = upgradeTimeRecallPromptGroup(group as PlotPromptSegmentLike[]);
    if (!upgraded) return group;
    changed = true;
    return upgraded;
  };

  if ('promptGroup' in holder) {
    const group = upgradeGroupValue(holder['promptGroup']);
    if (group !== holder['promptGroup']) next['promptGroup'] = group;
  }

  if (Array.isArray(holder['tasks'])) {
    const rawTasks = holder['tasks'];
    const tasks = rawTasks.map(task => {
      if (!isPlainObject(task)) return task;
      const group = upgradeGroupValue(task['promptGroup']);
      return group === task['promptGroup'] ? task : { ...task, promptGroup: group };
    });
    if (tasks.some((task, index) => task !== rawTasks[index])) {
      changed = true;
      next['tasks'] = tasks;
    }
  }

  if (Array.isArray(holder['promptPresets'])) {
    const rawPresets = holder['promptPresets'];
    const presets = rawPresets.map(preset => {
      if (!isPlainObject(preset)) return preset;
      return upgradeTimeRecallPrefill(preset) ?? preset;
    });
    if (presets.some((preset, index) => preset !== rawPresets[index])) {
      changed = true;
      next['promptPresets'] = presets;
    }
  }

  return changed ? next : null;
}

/** Legacy `_ACU`-suffixed alias (same function, adapted semantics). */
export const upgradeTimeRecallPrefill_ACU = upgradeTimeRecallPrefill;

/** Legacy `_ACU`-suffixed alias. */
export const upgradeTimeRecallPromptGroup_ACU = upgradeTimeRecallPromptGroup;

function normalizePromptGroup(rawGroup: unknown): PlotPromptSegmentLike[] | undefined {
  if (!Array.isArray(rawGroup) || rawGroup.length === 0) return undefined;
  const segments: PlotPromptSegmentLike[] = [];
  for (const item of rawGroup) {
    if (!isPlainObject(item)) continue;
    const content = typeof item['content'] === 'string' ? item['content'] : '';
    // Preserve locked/main-slot placeholder segments even when momentarily
    // empty; the scheduler skips empty-content segments at send time.
    const hasSlotMarker =
      typeof item['mainSlot'] === 'string'
      || item['isMain'] === true
      || item['isMain2'] === true
      || item['deletable'] === false;
    if (!content.trim() && !hasSlotMarker) continue;
    // Master role normalization (PW-12): legacy `AI` becomes `assistant`,
    // never `user`; only genuinely unknown roles fall back to `user`.
    const role: PlotPromptSegment['role'] = normalizePlotPromptRole(item['role']);
    // Lossless: keep deletable/mainSlot/isMain/isMain2 and any other extras.
    const extras = collectUnknownExtras(item, PROMPT_SEGMENT_KNOWN_KEYS);
    segments.push({ ...extras, role, content } as PlotPromptSegmentLike);
  }
  if (segments.length === 0) return undefined;
  // Automatic upgrade: legacy time-recall assistant tail → user prefill.
  return upgradeTimeRecallPromptGroup(segments) ?? segments;
}

function extractPromptsFromLegacyGroup(promptGroup: readonly PlotPromptSegment[] | undefined): {
  systemPrompt?: string;
  userPrompt?: string;
} {
  if (!promptGroup || promptGroup.length === 0) return {};
  const systemParts: string[] = [];
  const userParts: string[] = [];

  for (const seg of promptGroup) {
    // The upgraded user prefill is send-time framing, not task prompt text;
    // keep it out of the derived legacy `prompt` field (the old assistant
    // tail was likewise excluded from user parts).
    if (isUpgradedTimeRecallTail(seg)) continue;
    const content = seg.content.trim();
    if (!content) continue;
    if (seg.role === 'system') {
      systemParts.push(content);
    } else if (seg.role === 'user') {
      userParts.push(content);
    }
  }

  return {
    ...(systemParts.length > 0 ? { systemPrompt: systemParts.join('\n\n') } : {}),
    ...(userParts.length > 0 ? { userPrompt: userParts.join('\n\n') } : {}),
  };
}

function serializeRulesField(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    return raw.trim().length > 0 ? raw : undefined;
  }
  if (Array.isArray(raw) && raw.length > 0) {
    try {
      return JSON.stringify(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Creates the built-in "时间召回" preset ported from `d681465c:defaults-json.js`
 * with full multi-segment `promptGroup` (trailing segment is the `user`
 * prefill `USER_PREFILL_CONTENT`, upgraded from the legacy assistant tail),
 * `finalSystemDirective`, `contextTurns: 3`, rates `1/1/0/1`
 * (`rateErotic: 0` master default), and `maxRetries: 3`.
 */
export function createBuiltinTimeRecallPreset(): PlotPresetConfig {
  const promptGroupCopy = DEFAULT_TIME_RECALL_PROMPT_GROUP.map(seg => ({ ...seg }));
  return {
    id: BUILTIN_TIME_RECALL_PRESET_ID,
    name: '时间召回',
    builtin: true,
    description: '内置预设（v4.9）：天之音从已发生的事件概览中按内容筛选相关 AM 编码并按时间距离分组输出 <recall>。',
    rateLimitMs: 0,
    contextTurns: DEFAULT_PLOT_CONTEXT_TURNS,
    recallCount: DEFAULT_PLOT_RECALL_COUNT,
    rateMain: 1,
    ratePersonal: 1,
    // Master default (`DEFAULT_PLOT_SETTINGS_ACU.rateErotic`, PW-10): the
    // built-in time-recall preset ships with the erotic rate at 0.
    rateErotic: 0,
    rateCuckold: 1,
    finalSystemDirective: DEFAULT_TIME_RECALL_FINAL_SYSTEM_DIRECTIVE,
    contextExcludeRules: JSON.stringify(DEFAULT_TIME_RECALL_CONTEXT_EXCLUDE_RULES),
    tasks: [
      {
        id: 'defaultPlotTask',
        name: '默认任务',
        enabled: true,
        stage: 1,
        order: 0,
        systemPrompt: '',
        prompt: TIME_RECALL_TASK_RULES,
        promptGroup: promptGroupCopy,
        extractTags: 'recall',
        extractInjectTags: '',
        allowEmptyTags: false,
        minResponseLength: 0,
        maxRetries: DEFAULT_PLOT_MAX_RETRIES,
      },
    ],
  };
}

/**
 * Returns a fresh array of all built-in plot progression presets.
 */
export function createBuiltinPlotPresets(): PlotPresetConfig[] {
  return [createBuiltinTimeRecallPreset()];
}

/**
 * Normalizes an unknown raw task object (including legacy plot task fields) into
 * a canonical `PlotTaskConfig`, or returns `null` if invalid.
 */
const PLOT_TASK_KNOWN_KEYS: ReadonlySet<string> = new Set([
  'id', 'name', 'enabled', 'stage', 'phase', 'order',
  'prompt', 'content', 'systemPrompt', 'promptGroup',
  'extractTags', 'extractInjectTags', 'allowEmptyTags',
  'presetId', 'apiPresetId', 'taskApiPreset',
  'minResponseLength', 'minLength', 'maxRetries',
  'agentControl',
  'description', 'triggerWhen', 'mergeStrategy', 'finalDirectiveTemplate',
]);

export function normalizePlotTask(
  raw: unknown,
  fallbackIndex = 0,
): PlotTaskConfigLike | null {
  if (!isPlainObject(raw)) return null;

  const rawId = readOptionalString(raw['id']);
  const rawName = readOptionalString(raw['name']);
  const rawPrompt = readOptionalString(raw['prompt']) ?? readOptionalString(raw['content']);
  const rawSystemPrompt = readOptionalString(raw['systemPrompt']);
  const rawExtractTags = readTagString(raw['extractTags']);
  const promptGroup = normalizePromptGroup(raw['promptGroup']);
  const legacyPrompts = extractPromptsFromLegacyGroup(promptGroup);

  const hasMeaningfulField =
    rawId !== undefined
    || rawName !== undefined
    || rawPrompt !== undefined
    || legacyPrompts.userPrompt !== undefined
    || rawSystemPrompt !== undefined
    || legacyPrompts.systemPrompt !== undefined
    || (rawExtractTags !== undefined && rawExtractTags.length > 0);

  if (!hasMeaningfulField) {
    return null;
  }

  const defaultId = `plot_task_${fallbackIndex + 1}`;
  const id = rawId
    ? sanitizePlotId(rawId, defaultId)
    : rawName
      ? sanitizePlotId(rawName, defaultId)
      : defaultId;
  const name = rawName ?? id;
  const enabled = raw['enabled'] === undefined ? true : readBoolean(raw['enabled'], true);
  const stage = readPositiveInt(raw['stage'] ?? raw['phase'], 1);
  const order = readNonNegativeInt(raw['order'], fallbackIndex);
  const prompt = rawPrompt ?? legacyPrompts.userPrompt ?? '';
  const systemPrompt = rawSystemPrompt ?? legacyPrompts.systemPrompt;
  const extractTags = rawExtractTags ?? '';
  const extractInjectTags = readTagString(raw['extractInjectTags']);
  const allowEmptyTags = raw['allowEmptyTags'] === undefined
    ? undefined
    : readBoolean(raw['allowEmptyTags'], false);
  const taskApiPreset = readOptionalString(raw['taskApiPreset']);
  const presetId = readOptionalString(raw['presetId'])
    ?? readOptionalString(raw['apiPresetId'])
    ?? taskApiPreset;
  const rawMinLen = raw['minResponseLength'] ?? raw['minLength'];
  const minResponseLength = rawMinLen === undefined
    ? undefined
    : readNonNegativeInt(rawMinLen, 0);
  const rawLoopSettings = isPlainObject(raw['loopSettings']) ? raw['loopSettings'] : undefined;
  const maxRetries = raw['maxRetries'] !== undefined
    ? readNonNegativeInt(raw['maxRetries'], DEFAULT_PLOT_MAX_RETRIES)
    : rawLoopSettings?.['maxRetries'] !== undefined
      ? readNonNegativeInt(rawLoopSettings['maxRetries'], DEFAULT_PLOT_MAX_RETRIES)
      : DEFAULT_PLOT_MAX_RETRIES;
  const agentControl = isPlainObject(raw['agentControl'])
    ? (cloneLosslessValue(raw['agentControl']) as Record<string, unknown>)
    : undefined;
  // Rich task-editing fields persisted by the UI — preserved verbatim.
  const description = readVerbatimString(raw['description']);
  const triggerWhen = readVerbatimString(raw['triggerWhen']);
  const mergeStrategy = readVerbatimString(raw['mergeStrategy'])?.trim() || undefined;
  const finalDirectiveTemplate = readVerbatimString(raw['finalDirectiveTemplate']);

  // Lossless: unknown extra fields ride along (deep-cloned) instead of being dropped.
  const extras = collectUnknownExtras(raw, PLOT_TASK_KNOWN_KEYS);

  return {
    ...extras,
    id,
    name,
    enabled,
    stage,
    order,
    prompt,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(promptGroup !== undefined ? { promptGroup } : {}),
    extractTags,
    ...(extractInjectTags !== undefined && extractInjectTags.length > 0 ? { extractInjectTags } : {}),
    ...(allowEmptyTags !== undefined ? { allowEmptyTags } : {}),
    ...(presetId !== undefined ? { presetId } : {}),
    ...(taskApiPreset !== undefined ? { taskApiPreset } : {}),
    ...(minResponseLength !== undefined ? { minResponseLength } : {}),
    maxRetries,
    ...(agentControl !== undefined ? { agentControl } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(triggerWhen !== undefined ? { triggerWhen } : {}),
    ...(mergeStrategy !== undefined ? { mergeStrategy } : {}),
    ...(finalDirectiveTemplate !== undefined ? { finalDirectiveTemplate } : {}),
  } as PlotTaskConfigLike;
}

/**
 * Normalizes an unknown raw preset object (including legacy `plotTasks` / `promptGroup` /
 * `finalSystemDirective` / `rateMain..rateCuckold` / `contextExtractRules` / `replaceRules`)
 * into a canonical `PlotPresetConfig`, or returns `null` if invalid.
 */
const PLOT_PRESET_KNOWN_KEYS: ReadonlySet<string> = new Set([
  'id', 'name', 'builtin', 'description', 'tasks', 'plotTasks', 'promptGroup',
  'rateLimitMs', 'contextTurns', 'contextTurnCount',
  'injectTemplate', 'finalSystemDirective',
  'rateMain', 'ratePersonal', 'rateErotic', 'rateCuckold', 'recallCount',
  'contextExtractRules', 'contextExcludeRules', 'replaceRules',
]);

export function normalizePlotPreset(
  raw: unknown,
  fallbackId?: string,
): PlotPresetConfigLike | null {
  if (!isPlainObject(raw)) return null;

  const rawId = readOptionalString(raw['id']) ?? readOptionalString(fallbackId);
  const rawName = readOptionalString(raw['name']);
  const rawTasksCandidate = Array.isArray(raw['tasks'])
    ? raw['tasks']
    : Array.isArray(raw['plotTasks'])
      ? raw['plotTasks']
      : undefined;
  const topPromptGroup = normalizePromptGroup(raw['promptGroup']);

  if (!rawId && !rawName && !rawTasksCandidate && !topPromptGroup) {
    return null;
  }

  const tasks: PlotTaskConfig[] = [];
  if (rawTasksCandidate) {
    for (let i = 0; i < rawTasksCandidate.length; i += 1) {
      const normalized = normalizePlotTask(rawTasksCandidate[i], i);
      if (normalized) {
        tasks.push(normalized);
      }
    }
  } else if (topPromptGroup) {
    const fallbackTask = normalizePlotTask({
      id: 'defaultPlotTask',
      name: rawName ?? '默认任务',
      enabled: true,
      stage: 1,
      order: 0,
      promptGroup: topPromptGroup,
      extractTags: raw['extractTags'],
      extractInjectTags: raw['extractInjectTags'],
      minLength: raw['minLength'],
      maxRetries: isPlainObject(raw['loopSettings']) ? raw['loopSettings']['maxRetries'] : raw['maxRetries'],
    }, 0);
    if (fallbackTask) tasks.push(fallbackTask);
  }

  const id = sanitizePlotId(rawId ?? rawName ?? 'plot_preset', 'plot_preset');
  const name = rawName ?? id;
  const builtin = raw['builtin'] === true ? true : undefined;
  const description = readOptionalString(raw['description']);
  const rateLimitMs = raw['rateLimitMs'] === undefined
    ? undefined
    : readNonNegativeInt(raw['rateLimitMs'], 0);
  const rawContextTurns = raw['contextTurns'] ?? raw['contextTurnCount'];
  const contextTurns = rawContextTurns === undefined
    ? undefined
    : readNonNegativeInt(rawContextTurns, DEFAULT_PLOT_CONTEXT_TURNS);
  const injectTemplate = typeof raw['injectTemplate'] === 'string' && raw['injectTemplate'].trim().length > 0
    ? raw['injectTemplate']
    : undefined;
  const finalSystemDirective = typeof raw['finalSystemDirective'] === 'string' && raw['finalSystemDirective'].trim().length > 0
    ? raw['finalSystemDirective']
    : undefined;
  const rateMain = readFiniteNumber(raw['rateMain']);
  const ratePersonal = readFiniteNumber(raw['ratePersonal']);
  const rateErotic = readFiniteNumber(raw['rateErotic']);
  const rateCuckold = readFiniteNumber(raw['rateCuckold']);
  const recallCount = raw['recallCount'] === undefined ? undefined : readPositiveInt(raw['recallCount'], DEFAULT_PLOT_RECALL_COUNT);
  const contextExtractRules = serializeRulesField(raw['contextExtractRules']);
  const contextExcludeRules = serializeRulesField(raw['contextExcludeRules']);
  const replaceRules = Array.isArray(raw['replaceRules'])
    ? (cloneLosslessValue(raw['replaceRules']) as unknown[])
    : undefined;

  // Lossless: unknown preset-level fields (legacy contextExtractTags /
  // contextExcludeTags, extractTags, future UI fields, ...) are preserved.
  const extras = collectUnknownExtras(raw, PLOT_PRESET_KNOWN_KEYS);

  return {
    ...extras,
    id,
    name,
    ...(builtin ? { builtin: true } : {}),
    ...(description !== undefined ? { description } : {}),
    tasks,
    ...(rateLimitMs !== undefined ? { rateLimitMs } : {}),
    ...(contextTurns !== undefined ? { contextTurns } : {}),
    ...(injectTemplate !== undefined ? { injectTemplate } : {}),
    ...(finalSystemDirective !== undefined ? { finalSystemDirective } : {}),
    ...(rateMain !== undefined ? { rateMain } : {}),
    ...(ratePersonal !== undefined ? { ratePersonal } : {}),
    ...(rateErotic !== undefined ? { rateErotic } : {}),
    ...(rateCuckold !== undefined ? { rateCuckold } : {}),
    ...(recallCount !== undefined ? { recallCount } : {}),
    ...(contextExtractRules !== undefined ? { contextExtractRules } : {}),
    ...(contextExcludeRules !== undefined ? { contextExcludeRules } : {}),
    ...(replaceRules !== undefined ? { replaceRules } : {}),
  } as unknown as PlotPresetConfigLike;
}

/**
 * Validates and imports a plot preset from JSON text.
 */
export function importPlotPresetJson(
  jsonText: string,
): { ok: true; preset: PlotPresetConfig } | { ok: false; error: string } {
  if (typeof jsonText !== 'string' || !jsonText.trim()) {
    return { ok: false, error: 'Preset JSON must be a non-empty string' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'Preset JSON root must be an object' };
  }

  const rawTasks = Array.isArray(parsed['tasks'])
    ? parsed['tasks']
    : Array.isArray(parsed['plotTasks'])
      ? parsed['plotTasks']
      : null;

  if (!rawTasks) {
    return { ok: false, error: 'Preset JSON must contain a tasks array' };
  }

  const preset = normalizePlotPreset(parsed);
  if (!preset) {
    return { ok: false, error: 'Preset JSON is missing required preset metadata' };
  }

  if (rawTasks.length > 0 && preset.tasks.length === 0) {
    return { ok: false, error: 'Preset JSON contains no valid tasks' };
  }

  return { ok: true, preset };
}

/**
 * Serializes a `PlotPresetConfig` into deterministic pretty-printed JSON.
 */
export function exportPlotPresetJson(preset: PlotPresetConfig): string {
  const normalized = normalizePlotPreset(preset, preset.id) ?? preset;
  return JSON.stringify(normalized, null, 2);
}
