/**
 * domain/plot/plot-presets.ts — Built-in plot progression presets, legacy-compatible
 * task/preset normalization, and strict JSON import/export helpers.
 *
 * Zero global mutable state, zero side effects, zero legacy imports.
 */

import type { PlotPresetConfig, PlotTaskConfig } from '../m4-contracts';
import { parseTagList } from './plot-tag-utils';

export const BUILTIN_TIME_RECALL_PRESET_ID = 'builtin_time_recall';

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

function sanitizeId(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[^\w-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function extractPromptsFromLegacyGroup(promptGroup: unknown): {
  systemPrompt?: string;
  userPrompt?: string;
} {
  if (!Array.isArray(promptGroup)) return {};
  const systemParts: string[] = [];
  const userParts: string[] = [];

  for (const item of promptGroup) {
    if (!isPlainObject(item)) continue;
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    if (!content) continue;
    const role = typeof item.role === 'string' ? item.role.trim().toLowerCase() : 'user';
    if (role === 'system') {
      systemParts.push(content);
    } else if (role === 'user') {
      userParts.push(content);
    }
  }

  return {
    ...(systemParts.length > 0 ? { systemPrompt: systemParts.join('\n\n') } : {}),
    ...(userParts.length > 0 ? { userPrompt: userParts.join('\n\n') } : {}),
  };
}

/**
 * Creates the clean built-in "时间召回" two-stage preset:
 * - Stage 1: Recall task extracting `<recall>` memory references.
 * - Stage 2: Plot progression task consuming `{{recall}}` and outputting `<plot>`.
 */
export function createBuiltinTimeRecallPreset(): PlotPresetConfig {
  return {
    id: BUILTIN_TIME_RECALL_PRESET_ID,
    name: '时间召回',
    builtin: true,
    description: '两阶段内置预设：第一阶段召回与当前输入相关的历史纪要并按时间距离分组，第二阶段结合召回结果进行剧情推进规划。',
    rateLimitMs: 1000,
    contextTurns: 6,
    injectTemplate: '<time_recall>\n{{recall}}\n</time_recall>\n\n<plot_progression>\n{{plot}}\n</plot_progression>',
    tasks: [
      {
        id: 'time_recall',
        name: '时间召回',
        enabled: true,
        stage: 1,
        order: 0,
        systemPrompt: '你是记忆与时间整理助手。请根据当前用户输入与世界背景，筛选与之高度相关的历史纪要并按时间跨度分组输出。',
        prompt: [
          '请参考以下上下文，召回与当前剧情最相关的过往事件：',
          '',
          '<worldbook>',
          '{{worldbook}}',
          '</worldbook>',
          '',
          '<recent_messages>',
          '{{recentMessages}}',
          '</recent_messages>',
          '',
          '<user_input>',
          '{{userInput}}',
          '</user_input>',
          '',
          '请将筛选出的记忆按时间距离（now / today / days / weeks / months / unknown）分组，并严格包裹在 <recall>...</recall> 标签内输出。',
        ].join('\n'),
        extractTags: 'recall',
        extractInjectTags: 'recall',
        allowEmptyTags: true,
      },
      {
        id: 'plot_progression',
        name: '剧情推进',
        enabled: true,
        stage: 2,
        order: 0,
        systemPrompt: '你是剧情推进规划助手。请综合召回记忆、世界观设定与当前输入，生成连贯且富有张力的下一步剧情推进建议。',
        prompt: [
          '以下是第一阶段召回的相关历史记忆：',
          '<recall>',
          '{{recall}}',
          '</recall>',
          '',
          '<worldbook>',
          '{{worldbook}}',
          '</worldbook>',
          '',
          '<user_input>',
          '{{userInput}}',
          '</user_input>',
          '',
          '请基于上述记忆与当前输入，规划下一步的剧情发展、角色反应与伏笔衔接，并将结果包裹在 <plot>...</plot> 标签内输出。',
        ].join('\n'),
        extractTags: 'plot',
        extractInjectTags: 'plot',
        allowEmptyTags: false,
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
export function normalizePlotTask(
  raw: unknown,
  fallbackIndex = 0,
): PlotTaskConfig | null {
  if (!isPlainObject(raw)) return null;

  const rawId = readOptionalString(raw.id);
  const rawName = readOptionalString(raw.name);
  const rawPrompt = readOptionalString(raw.prompt) ?? readOptionalString(raw.content);
  const rawSystemPrompt = readOptionalString(raw.systemPrompt);
  const rawExtractTags = readTagString(raw.extractTags);
  const legacyPrompts = extractPromptsFromLegacyGroup(raw.promptGroup);

  const hasMeaningfulField =
    rawId !== undefined ||
    rawName !== undefined ||
    rawPrompt !== undefined ||
    legacyPrompts.userPrompt !== undefined ||
    rawSystemPrompt !== undefined ||
    legacyPrompts.systemPrompt !== undefined ||
    (rawExtractTags !== undefined && rawExtractTags.length > 0);

  if (!hasMeaningfulField) {
    return null;
  }

  const defaultId = `plot_task_${fallbackIndex + 1}`;
  const id = rawId
    ? sanitizeId(rawId, defaultId)
    : rawName
      ? sanitizeId(rawName, defaultId)
      : defaultId;
  const name = rawName ?? id;
  const enabled = raw.enabled === undefined ? true : readBoolean(raw.enabled, true);
  const stage = readPositiveInt(raw.stage ?? raw.phase, 1);
  const order = readNonNegativeInt(raw.order, fallbackIndex);
  const prompt = rawPrompt ?? legacyPrompts.userPrompt ?? '';
  const systemPrompt = rawSystemPrompt ?? legacyPrompts.systemPrompt;
  const extractTags = rawExtractTags ?? '';
  const extractInjectTags = readTagString(raw.extractInjectTags);
  const allowEmptyTags = raw.allowEmptyTags === undefined
    ? undefined
    : readBoolean(raw.allowEmptyTags, false);
  const presetId = readOptionalString(raw.presetId) ?? readOptionalString(raw.apiPresetId);
  const rawMinLen = raw.minResponseLength ?? raw.minLength;
  const minResponseLength = rawMinLen === undefined
    ? undefined
    : readNonNegativeInt(rawMinLen, 0);

  const normalized: PlotTaskConfig = {
    id,
    name,
    enabled,
    stage,
    order,
    prompt,
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    extractTags,
    ...(extractInjectTags !== undefined && extractInjectTags.length > 0 ? { extractInjectTags } : {}),
    ...(allowEmptyTags !== undefined ? { allowEmptyTags } : {}),
    ...(presetId !== undefined ? { presetId } : {}),
    ...(minResponseLength !== undefined ? { minResponseLength } : {}),
  };

  return normalized;
}

/**
 * Normalizes an unknown raw preset object (including legacy `plotTasks`) into
 * a canonical `PlotPresetConfig`, or returns `null` if invalid.
 */
export function normalizePlotPreset(
  raw: unknown,
  fallbackId?: string,
): PlotPresetConfig | null {
  if (!isPlainObject(raw)) return null;

  const rawId = readOptionalString(raw.id) ?? readOptionalString(fallbackId);
  const rawName = readOptionalString(raw.name);
  const rawTasksCandidate = Array.isArray(raw.tasks)
    ? raw.tasks
    : Array.isArray(raw.plotTasks)
      ? raw.plotTasks
      : undefined;

  if (!rawId && !rawName && !rawTasksCandidate) {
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
  }

  const id = sanitizeId(rawId ?? rawName ?? 'plot_preset', 'plot_preset');
  const name = rawName ?? id;
  const builtin = raw.builtin === true ? true : undefined;
  const description = readOptionalString(raw.description);
  const rateLimitMs = raw.rateLimitMs === undefined
    ? undefined
    : readNonNegativeInt(raw.rateLimitMs, 0);
  const contextTurns = raw.contextTurns === undefined
    ? undefined
    : readNonNegativeInt(raw.contextTurns, 0);
  const injectTemplate = typeof raw.injectTemplate === 'string' && raw.injectTemplate.trim().length > 0
    ? raw.injectTemplate
    : undefined;

  return {
    id,
    name,
    ...(builtin ? { builtin: true } : {}),
    ...(description !== undefined ? { description } : {}),
    tasks,
    ...(rateLimitMs !== undefined ? { rateLimitMs } : {}),
    ...(contextTurns !== undefined ? { contextTurns } : {}),
    ...(injectTemplate !== undefined ? { injectTemplate } : {}),
  };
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

  const rawTasks = Array.isArray(parsed.tasks)
    ? parsed.tasks
    : Array.isArray(parsed.plotTasks)
      ? parsed.plotTasks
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
