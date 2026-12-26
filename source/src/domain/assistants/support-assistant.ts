/**
 * domain/assistants/support-assistant.ts — On-demand KB-assisted product support
 * service with recursive diagnostics redaction and strict settings normalization.
 *
 * Zero global mutable state, zero side-effect imports, zero legacy imports.
 */

import { NOOP_LOGGER, type Logger } from '../../core/contracts';
import type {
  AiChatMessage,
  AiCompletionResult,
  AiToolCall,
  AiToolDefinition,
  AiUsageMetadata,
  ApiPresetConfig,
  ApiProtocolFormat,
  IAiGateway,
  ISettingsDomain,
} from '../contracts';
import type {
  ISupportAssistantDomain,
  SupportAssistantSettings,
  SupportChatTurnResult,
  SupportCustomApiFormat,
  SupportKbArticle,
  SupportKbTopicMeta,
} from '../m5-contracts';
import {
  getSupportDetailTopicIds,
  getSupportKbArticle,
  getSupportOverviewTopic,
  listSupportKbTopics,
  resolveSupportKbTopicId,
  SUPPORT_LEGACY_TOPIC_IDS,
} from './support-knowledge-base';

export interface SupportAssistantServiceOptions {
  readonly aiGateway: IAiGateway;
  readonly settings?: ISettingsDomain;
  readonly logger?: Logger;
  readonly maxToolRounds?: number;
}

const VALID_CUSTOM_API_FORMATS: readonly SupportCustomApiFormat[] = [
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
];

const SENSITIVE_KEY_EXACT: ReadonlySet<string> = new Set([
  'apikey',
  'authorization',
  'proxyauthorization',
  'token',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'idtoken',
  'bearertoken',
  'sessiontoken',
  'cookie',
  'setcookie',
  'cookies',
  'secret',
  'clientsecret',
  'apisecret',
  'password',
  'passwd',
  'xapikey',
]);

const SENSITIVE_KEY_PATTERN = /api[-_]?key|authorization|cookie|secret|password|(?:^|[_-])token(?:$|[_-])|Token$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampFiniteNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function normalizeCustomApiFormat(value: unknown): SupportCustomApiFormat {
  const raw = String(value ?? '').trim();
  return VALID_CUSTOM_API_FORMATS.includes(raw as SupportCustomApiFormat)
    ? (raw as SupportCustomApiFormat)
    : 'openai_compat';
}

function protocolFromSupportFormat(format: SupportCustomApiFormat): ApiProtocolFormat {
  if (format === 'claude_messages') return 'anthropic';
  if (format === 'gemini_interactions' || format === 'gemini_generate_content') return 'gemini';
  return 'openai';
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/[-_\s]/g, '').toLowerCase();
  if (SENSITIVE_KEY_EXACT.has(normalized)) return true;
  return SENSITIVE_KEY_PATTERN.test(key);
}

export function createDefaultSupportAssistantSettings(): SupportAssistantSettings {
  return {
    apiSource: 'preset',
    apiPresetName: '',
    customApiConfig: {
      url: '',
      apiKey: '',
      model: '',
      customApiFormat: 'openai_compat',
      sendChannel: 'tavern',
      maxTokens: 4096,
      temperature: 0.3,
    },
    includeDiagnostics: false,
  };
}

export function normalizeSupportAssistantSettings(raw: unknown): SupportAssistantSettings {
  const defaults = createDefaultSupportAssistantSettings();
  if (!isRecord(raw)) return defaults;

  const customSrc = isRecord(raw.customApiConfig) ? raw.customApiConfig : {};
  return {
    apiSource: raw.apiSource === 'custom' ? 'custom' : 'preset',
    apiPresetName: typeof raw.apiPresetName === 'string' ? raw.apiPresetName.trim() : '',
    customApiConfig: {
      url: typeof customSrc.url === 'string' ? customSrc.url.trim() : '',
      apiKey: typeof customSrc.apiKey === 'string' ? customSrc.apiKey.trim() : '',
      model: typeof customSrc.model === 'string' ? customSrc.model.trim() : '',
      customApiFormat: normalizeCustomApiFormat(customSrc.customApiFormat),
      sendChannel: customSrc.sendChannel === 'direct' ? 'direct' : 'tavern',
      maxTokens: Math.trunc(clampFiniteNumber(customSrc.maxTokens, defaults.customApiConfig.maxTokens, 256, 65536)),
      temperature: Number(clampFiniteNumber(customSrc.temperature, defaults.customApiConfig.temperature, 0, 2).toFixed(2)),
    },
    includeDiagnostics: raw.includeDiagnostics === true,
  };
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out = value.map(item => redactValue(item, seen));
    seen.delete(value);
    return out;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) {
        continue;
      }
      out[key] = redactValue(entryValue, seen);
    }
    seen.delete(value);
    return out;
  }
  return String(value);
}

/**
 * Recursively clones a diagnostics object while stripping sensitive credential
 * fields (`apiKey`, `authorization`, `token`, `cookie`, `secret`, `password`, etc.).
 */
export function redactDiagnosticsForSupport(
  raw: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (!isRecord(raw)) return {};
  const seen = new WeakSet<object>();
  const redacted = redactValue(raw, seen);
  return isRecord(redacted) ? redacted : {};
}

function formatTopicIndex(topics: readonly SupportKbTopicMeta[]): string {
  return topics
    .map(topic => `- [${topic.category}] \`${topic.id}\` | ${topic.title}: ${topic.summary}`)
    .join('\n');
}

function formatArticleBlock(article: SupportKbArticle): string {
  return `=== Topic: ${article.title} (${article.id}) ===\n${article.content}`;
}

export const SUPPORT_JPL_SPEC_DIRECTIVE = '回复遵循 JPL Publication 95-9(NASA-CR-198884)';

export const SUPPORT_KB_TOOL_NAME = 'read_support_kb';

/** Conversation history passed to the model is capped (d681465c parity). */
export const MAX_SUPPORT_HISTORY_MESSAGES = 20;
export const MAX_SUPPORT_HISTORY_MESSAGE_CHARS = 4000;

export interface SupportSystemPromptOptions {
  readonly uiModeLabel?: string;
  readonly diagnosticsText?: string;
}

/**
 * Builds the support system prompt (d681465c parity): Chinese product
 * overview + troubleshooting methodology + UI mode context, with the
 * redacted diagnostics summary carried in the system message itself.
 * The intentional `SUPPORT_JPL_SPEC_DIRECTIVE` line is preserved verbatim.
 */
export function buildSupportSystemPrompt(
  topics: readonly SupportKbTopicMeta[],
  options?: SupportSystemPromptOptions,
): string {
  const overview = getSupportOverviewTopic();
  const modeLabel = options?.uiModeLabel?.trim() ?? '';
  const modeHint = modeLabel ? `用户当前界面模式：${modeLabel}。` : '';
  const diagnosticsText = options?.diagnosticsText?.trim() ?? '';

  const sections: string[] = [
    '你是 UnbirthDB（TauriTavern 专用数据库扩展）的内置智能客服与故障排查助手。',
    SUPPORT_JPL_SPEC_DIRECTIVE,
    '',
    '【Agent 查证流程】',
    '1. 先阅读下方「产品概览」与「知识库专题目录」，结合用户输入判断需要哪部分详细知识。',
    '2. 若仅凭「产品概览」即可完整准确回答简单问题，直接回复用户即可。',
    `3. 若问题涉及具体配置项、联动规则、操作步骤或报错排查，优先调用工具 \`${SUPPORT_KB_TOOL_NAME}\`（传入 1～4 个专题 ID）调阅详细文档后再作答；如果当前接口不支持原生工具，则只输出 \`<kb_lookup>["专题ID1","专题ID2"]</kb_lookup>\` 触发调阅。`,
    '4. 收到调阅返回的专题详文后，若仍有缺口可继续调阅其他专题；资料充分后直接输出最终回复（最终回复中不要再出现 `<kb_lookup>` 标签）。',
    `旧版专题 ID（${SUPPORT_LEGACY_TOPIC_IDS.join('、')}）仍可直接调阅，系统会自动映射到对应新专题。`,
    '',
    '【答疑准则】',
    '1. 严格以「产品概览」、已调阅的知识库专题以及「脱敏诊断信息（如提供）」为事实依据；知识库未覆盖的内容直接说明资料未覆盖，并建议通过「高级工具 → Debug 问题上报」导出报告排查，严禁编造不存在的菜单、按钮、开关或参数。',
    '2. 你只提供排查思路与操作步骤，绝不宣称自己已经帮用户修改了设置、世界书或表格数据。',
    '3. 指引界面路径时，结合用户当前所处模式给出清晰的页面名、区块名和开关名（若功能在基础模式不可见，先提醒如何切换到高手模式）。',
    '4. 当附带了脱敏诊断信息时，优先结合近期报错日志与开关状态定位最可能原因，再按优先级给出可立即验证的排查步骤。',
    '5. 严禁暴露或猜测任何内部源码文件名、函数名或行号，只使用用户界面可见的术语。',
    ...(modeHint ? ['', modeHint] : []),
    '',
    '【产品概览】',
    overview ? formatArticleBlock(overview) : '',
    '',
    '【知识库专题目录（按需调用 read_support_kb 调阅详文）】',
    'Knowledge base topic index:',
    formatTopicIndex(topics),
  ];

  if (diagnosticsText) {
    sections.push('', '【用户授权附带的脱敏诊断信息（不含 API Key 与聊天正文）】', diagnosticsText);
  }

  return sections.join('\n');
}

/** Native `read_support_kb` tool definition offered on every non-final round (d681465c parity). */
export function buildSupportKbNativeTool(): AiToolDefinition {
  const enumIds = Array.from(new Set([
    ...getSupportDetailTopicIds(),
    ...SUPPORT_LEGACY_TOPIC_IDS.filter(id => id !== 'overview'),
  ]));
  return {
    type: 'function',
    function: {
      name: SUPPORT_KB_TOOL_NAME,
      description: '按专题 ID 调阅 UnbirthDB 产品知识库的详细文档。可一次调阅 1～4 个相关专题；拿到详文后再整理回答。',
      parameters: {
        type: 'object',
        properties: {
          topic_ids: {
            type: 'array',
            items: { type: 'string', enum: enumIds },
            description: '需要查阅的专题 ID 列表，例如 ["api", "troubleshooting"]。旧版专题 ID 也可直接使用，系统会自动映射。',
          },
          reason: {
            type: 'string',
            description: '简述为什么需要查阅这些专题（可选）。',
          },
        },
        required: ['topic_ids'],
        additionalProperties: false,
      },
    },
  };
}

const TOPIC_ID_SEPARATOR_RE = /[\s,，、;；]+/;
// Object keys (in priority order) that carry a topic ID list in tool args
// and in JSON lookup payloads (d681465c parity + current `lookup_topics`).
const TOPIC_LIST_KEYS = ['topic_ids', 'topicIds', 'topics', 'lookup_topics'] as const;

type AddTopicId = (rawId: string) => void;

function cleanTopicToken(rawId: string): string {
  return rawId
    .trim()
    .replace(/^["'`[\]]+/g, '')
    .replace(/["'`[\]]+$/g, '')
    .trim()
    .toLowerCase();
}

function addIdsFromUnknown(raw: unknown, addId: AddTopicId): void {
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        addIdsFromUnknown(item, addId);
      } else if (item !== null && item !== undefined && typeof item !== 'object') {
        addId(String(item));
      }
    }
    return;
  }
  if (typeof raw === 'string') {
    for (const token of raw.split(TOPIC_ID_SEPARATOR_RE)) {
      addId(token);
    }
  }
}

function addIdsFromParsedJson(parsed: unknown, addId: AddTopicId): void {
  if (Array.isArray(parsed)) {
    addIdsFromUnknown(parsed, addId);
    return;
  }
  if (typeof parsed === 'string') {
    addIdsFromUnknown(parsed, addId);
    return;
  }
  if (isRecord(parsed)) {
    for (const key of TOPIC_LIST_KEYS) {
      if (parsed[key] !== undefined) {
        addIdsFromUnknown(parsed[key], addId);
        return;
      }
    }
    const single = parsed['topic_id'] ?? parsed['topicId'];
    if (single !== undefined) addIdsFromUnknown(single, addId);
  }
}

function parseLookupBody(body: string, addId: AddTopicId): void {
  const inner = body.trim();
  if (!inner) return;
  try {
    const parsed: unknown = JSON.parse(inner);
    addIdsFromParsedJson(parsed, addId);
    return;
  } catch {
    // Non-JSON body: fall through to separator tokenization （中文逗号/顿号兼容）.
  }
  for (const token of inner.split(TOPIC_ID_SEPARATOR_RE)) {
    addId(token);
  }
}

/**
 * Parses a native `read_support_kb` tool-call argument string into topic IDs.
 * Accepts `{"topic_ids":[...]}`, `topicIds`, `topics`, a bare JSON array,
 * or a separator-delimited string (d681465c parity).
 */
export function parseSupportKbToolArgs(rawArgs: string): string[] {
  const requested: string[] = [];
  const seen = new Set<string>();
  const addId: AddTopicId = (rawId) => {
    const id = cleanTopicToken(rawId);
    if (!id || seen.has(id)) return;
    seen.add(id);
    requested.push(id);
  };
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    addIdsFromParsedJson(parsed, addId);
  } catch {
    addIdsFromUnknown(rawArgs, addId);
  }
  return requested;
}

/**
 * Parses topic IDs from the first `<kb_lookup>...</kb_lookup>` tag, accepting
 * JSON arrays, `{topic_ids|topics|lookup_topics}` objects, and
 * comma/Chinese-separator delimited lists (d681465c parity).
 */
export function parseSupportKbLookupTag(content: string): string[] {
  const match = /<kb_lookup>([\s\S]*?)<\/kb_lookup>/i.exec(String(content || ''));
  if (!match) return [];
  const requested: string[] = [];
  const seen = new Set<string>();
  parseLookupBody(match[1] ?? '', (rawId) => {
    const id = cleanTopicToken(rawId);
    if (!id || seen.has(id)) return;
    seen.add(id);
    requested.push(id);
  });
  return requested;
}

/**
 * Collects every requested topic ID from a model reply: all `<kb_lookup>`
 * tags (JSON array/object or separator lists incl. Chinese `，`/`、`),
 * plus bare/fenced JSON lookup payloads.
 */
export function parseLookupTopicsFromResponse(content: string): string[] {
  const requested: string[] = [];
  const seen = new Set<string>();
  const addId: AddTopicId = (rawId) => {
    const id = cleanTopicToken(rawId);
    if (!id || seen.has(id)) return;
    seen.add(id);
    requested.push(id);
  };

  // Format 1: <kb_lookup>...</kb_lookup> (JSON or separator list)
  const tagRegex = /<kb_lookup>([\s\S]*?)<\/kb_lookup>/gi;
  let tagMatch: RegExpExecArray | null = tagRegex.exec(content);
  while (tagMatch !== null) {
    parseLookupBody(tagMatch[1] ?? '', addId);
    tagMatch = tagRegex.exec(content);
  }

  // Format 2: JSON array/object payloads (fenced or bare whole-reply)
  const jsonCandidates: string[] = [];
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null = fencedRegex.exec(content);
  while (fenceMatch !== null) {
    if (fenceMatch[1]) jsonCandidates.push(fenceMatch[1].trim());
    fenceMatch = fencedRegex.exec(content);
  }
  const trimmed = content.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    jsonCandidates.push(trimmed);
  }

  for (const candidate of jsonCandidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      addIdsFromParsedJson(parsed, addId);
    } catch {
      // Ignore non-JSON fences or prose.
    }
  }

  return requested;
}

/** Removes `<kb_lookup>` blocks plus bare/fenced JSON lookup objects/arrays. */
export function stripLookupTags(content: string): string {
  let result = content.replace(/<kb_lookup>[\s\S]*?<\/kb_lookup>/gi, '');
  result = result.replace(/```(?:json)?\s*\{[\s\S]*?"(?:lookup_topics|topic_ids|topicIds|topics)"[\s\S]*?\}\s*```/gi, '');
  result = result.replace(/\{[^{}]*"(?:lookup_topics|topic_ids|topicIds|topics)"[^{}]*\}/g, '');
  return result.trim();
}

/** Usage as accumulated across rounds; cache fields are read when the gateway produces them. */
export type SupportAccumulatedUsage = AiUsageMetadata & {
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly cachedTokens?: number;
};

type SupportUsageLike = AiUsageMetadata & {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cachedTokens?: number;
};

function usageNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function sumUsageField(base: number | undefined, next: number | undefined): number | undefined {
  if (base === undefined && next === undefined) return undefined;
  return (base ?? 0) + (next ?? 0);
}

/**
 * Sums usage across ALL rounds of a multi-turn KB lookup (d681465c parity):
 * prompt/completion/total/reasoning and cache read/write tokens accumulate
 * instead of keeping only the last round.
 */
export function mergeSupportUsage(
  base: SupportAccumulatedUsage | undefined,
  next: AiUsageMetadata | SupportAccumulatedUsage | undefined,
): SupportAccumulatedUsage | undefined {
  if (!next) return base;
  const nextLike = next as SupportUsageLike;
  const baseLike = base as SupportUsageLike | undefined;

  const promptTokens = sumUsageField(usageNumber(baseLike?.promptTokens), usageNumber(nextLike.promptTokens));
  const completionTokens = sumUsageField(usageNumber(baseLike?.completionTokens), usageNumber(nextLike.completionTokens));
  const totalTokens = sumUsageField(usageNumber(baseLike?.totalTokens), usageNumber(nextLike.totalTokens));
  const reasoningTokens = sumUsageField(usageNumber(baseLike?.reasoningTokens), usageNumber(nextLike.reasoningTokens));
  const cachedPromptTokens = sumUsageField(usageNumber(baseLike?.cachedPromptTokens), usageNumber(nextLike.cachedPromptTokens));
  const cachedTokens = sumUsageField(usageNumber(baseLike?.cachedTokens), usageNumber(nextLike.cachedTokens));
  const cacheReadTokens = sumUsageField(usageNumber(baseLike?.cacheReadTokens), usageNumber(nextLike.cacheReadTokens));
  const cacheWriteTokens = sumUsageField(usageNumber(baseLike?.cacheWriteTokens), usageNumber(nextLike.cacheWriteTokens));

  const merged: SupportAccumulatedUsage = {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
  return Object.keys(merged).length > 0 ? merged : base;
}

/** Truncates history for the model: latest 20 messages, max 4000 chars each (d681465c parity). */
export function sanitizeSupportHistory(
  history: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[],
): { role: 'user' | 'assistant'; content: string }[] {
  return history
    .filter(item => (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string' && item.content.trim().length > 0)
    .slice(-MAX_SUPPORT_HISTORY_MESSAGES)
    .map(item => {
      const content = item.content.trim();
      return {
        role: item.role,
        content: content.length > MAX_SUPPORT_HISTORY_MESSAGE_CHARS
          ? `${content.slice(0, MAX_SUPPORT_HISTORY_MESSAGE_CHARS)}…`
          : content,
      };
    });
}

function errorStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const record = err as Record<string, unknown>;
  for (const key of ['status', 'httpStatus', 'statusCode', 'code']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  }
  return undefined;
}

/**
 * True when a completion failure looks like "tools unsupported" (HTTP 400 or
 * an unsupported/invalid-tool message), which triggers the one-time fallback
 * to the text `<kb_lookup>` protocol (d681465c parity). Aborts never qualify.
 */
export function isSupportToolUnsupportedError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') return false;
  if (errorStatusCode(err) === 400) return true;
  const message = err instanceof Error ? err.message : String(err ?? '');
  if (/\b400\b/.test(message)) return true;
  return /tool/i.test(message) && /(unsupported|not supported|invalid|unknown|unrecognized)/i.test(message);
}

export interface SupportOfflineErrorItem {
  readonly id: number;
  readonly timestamp: number;
  readonly message: string;
  readonly tag: string;
  readonly hintId: string | null;
}

/** Maps a raw log entry to the offline-error shape the UI renders (`tag` included). */
export function mapSupportOfflineError(entry: {
  readonly id: number;
  readonly timestamp: number;
  readonly message: string;
  readonly detail?: string;
  readonly tag?: string;
}): SupportOfflineErrorItem {
  return {
    id: entry.id,
    timestamp: entry.timestamp,
    message: entry.message,
    tag: entry.tag?.trim() || '运行日志',
    hintId: null,
  };
}

export interface SupportConnectionTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly elapsedMs: number;
  readonly model: string;
  readonly reply: string;
  readonly note: string;
  readonly error?: string;
}

/**
 * Resolves whether the support API target is actually ready. A preset name
 * that no longer resolves is NOT ready (no green "ready" badge on a dead preset).
 */
export function resolveSupportApiTarget(
  settings: SupportAssistantSettings,
  resolvePreset: (name: string) => { readonly name: string; readonly model: string; readonly endpoint: string } | null,
): { readonly ok: true; readonly label: string; readonly model: string } | { readonly ok: false; readonly error: string; readonly label: string } {
  if (settings.apiSource === 'custom') {
    const { url, model } = settings.customApiConfig;
    if (!url.trim() || !model.trim()) {
      return { ok: false, error: '请填写独立 API 的接口地址与模型名。', label: '独立 API（未就绪）' };
    }
    return { ok: true, label: '独立 API', model: model.trim() };
  }
  const presetName = settings.apiPresetName.trim();
  if (!presetName) {
    return { ok: false, error: '尚未配置可用 API 预设。', label: '未配置 API' };
  }
  const preset = resolvePreset(presetName);
  if (preset && preset.endpoint.trim() && preset.model.trim()) {
    return { ok: true, label: `预设：${preset.name}`, model: preset.model };
  }
  return {
    ok: false,
    error: `所选 API 预设「${presetName}」已不存在或不完整，请重新选择。`,
    label: `预设：${presetName}（已失效）`,
  };
}

/** Turn result with diagnostics metadata (rounds actually spent, API label, usage). */
export type SupportChatTurnResultWithMeta = SupportChatTurnResult & {
  readonly rounds: number;
  readonly apiLabel: string;
  readonly model?: string;
  readonly usage?: SupportAccumulatedUsage;
};

export class SupportAssistantService implements ISupportAssistantDomain {
  private readonly aiGateway: IAiGateway;
  private readonly settings?: ISettingsDomain;
  private readonly logger: Logger;
  private readonly maxToolRounds: number;
  private disposed = false;

  constructor(options: SupportAssistantServiceOptions) {
    this.aiGateway = options.aiGateway;
    this.settings = options.settings;
    this.logger = options.logger ?? NOOP_LOGGER;
    const rawRounds = options.maxToolRounds ?? 3;
    this.maxToolRounds = Number.isFinite(rawRounds) ? Math.max(0, Math.trunc(rawRounds)) : 3;
  }

  getSettings(): SupportAssistantSettings {
    if (!this.settings) {
      return createDefaultSupportAssistantSettings();
    }
    const sections = this.settings.getActiveProfile().sections;
    const rawSupport = sections.supportAssistantSettings ?? sections.supportAssistant ?? sections.support;
    return normalizeSupportAssistantSettings(rawSupport);
  }

  listKnowledgeTopics(): readonly SupportKbTopicMeta[] {
    return listSupportKbTopics();
  }

  getKnowledgeArticle(topicId: string): SupportKbArticle | null {
    return getSupportKbArticle(topicId);
  }

  async ask(request: {
    question: string;
    history?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
    diagnosticsProvider?: () => Record<string, unknown>;
    /** Current UI mode label （基础模式/高手模式） carried into the system prompt. */
    uiModeLabel?: string;
    signal?: AbortSignal;
    /**
     * Fresh settings snapshot from the caller (e.g. Pinia state right after
     * save). When provided it wins over the settings-domain snapshot, which
     * may lag behind an in-flight write.
     */
    settingsOverride?: SupportAssistantSettings;
  }): Promise<SupportChatTurnResultWithMeta> {
    const emptyResult = (error?: string): SupportChatTurnResultWithMeta => ({
      ok: false,
      reply: '',
      consultedTopics: [],
      diagnosticsAttached: false,
      rounds: 0,
      apiLabel: request.settingsOverride?.apiSource === 'custom' ? '独立 API' : 'API 预设',
      ...(error ? { error } : {}),
    });
    const question = request.question.trim();
    if (!question) {
      return emptyResult('Support question must not be empty.');
    }

    const supportSettings = request.settingsOverride
      ? normalizeSupportAssistantSettings(request.settingsOverride)
      : this.getSettings();
    const topicIndex = this.listKnowledgeTopics();

    // Diagnostics ride in the SYSTEM message (d681465c parity), never the user turn.
    let diagnosticsAttached = false;
    let diagnosticsText: string | undefined;
    if (supportSettings.includeDiagnostics && request.diagnosticsProvider) {
      try {
        const rawDiagnostics = request.diagnosticsProvider();
        const redacted = redactDiagnosticsForSupport(rawDiagnostics);
        diagnosticsText = JSON.stringify(redacted, null, 2);
        diagnosticsAttached = true;
      } catch (diagErr) {
        const msg = diagErr instanceof Error ? diagErr.message : String(diagErr);
        this.logger.warn('[SupportAssistant] Failed to collect diagnostics snapshot:', msg);
      }
    }

    const messages: AiChatMessage[] = [
      {
        role: 'system',
        content: buildSupportSystemPrompt(topicIndex, {
          uiModeLabel: request.uiModeLabel,
          ...(diagnosticsText !== undefined ? { diagnosticsText } : {}),
        }),
      },
      ...sanitizeSupportHistory(request.history ?? []),
      { role: 'user', content: question },
    ];

    const consultedTopics: string[] = [];
    const consultedSet = new Set<string>();
    const attemptedMissingSet = new Set<string>();

    const customCfg = supportSettings.customApiConfig;
    const presetOverride: ApiPresetConfig | undefined =
      supportSettings.apiSource === 'custom'
        ? {
            id: '__support_custom__',
            name: 'Support Assistant Custom',
            protocol: protocolFromSupportFormat(customCfg.customApiFormat),
            endpoint: customCfg.url,
            apiKey: customCfg.apiKey,
            model: customCfg.model,
            customApiFormat: customCfg.customApiFormat,
            sendChannel: customCfg.sendChannel === 'direct' ? 'direct' : 'tavern',
            stream: false,
            reasoningEffort: 'auto',
            temperature: customCfg.temperature,
            maxTokens: customCfg.maxTokens,
            contextLimitTokens: 0,
            maxConcurrency: 0,
            rateLimitRpm: 0,
            customHeaders: {},
            extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
          }
        : undefined;
    const presetId =
      supportSettings.apiSource === 'preset' && supportSettings.apiPresetName
        ? supportSettings.apiPresetName
        : undefined;

    const apiLabel = supportSettings.apiSource === 'custom'
      ? '独立 API'
      : supportSettings.apiPresetName
        ? `预设：${supportSettings.apiPresetName}`
        : '当前 API 预设';
    let rounds = 0;
    let lastCompletion: AiCompletionResult | null = null;
    let totalUsage: SupportAccumulatedUsage | undefined;
    let nativeToolsEnabled = true;
    const kbTool = buildSupportKbNativeTool();
    const seenCallIds = new Set<string>();
    const loadedArticleById = new Map<string, SupportKbArticle>();

    const accumulatedUsage = (): SupportAccumulatedUsage | undefined =>
      totalUsage ?? (lastCompletion?.usage ? mergeSupportUsage(undefined, lastCompletion.usage) : undefined);

    const completionModel = (): string | undefined => lastCompletion?.model;

    const buildResult = (reply: string): SupportChatTurnResultWithMeta => {
      const usage = accumulatedUsage();
      const model = completionModel();
      return {
        ok: true,
        reply,
        consultedTopics: consultedTopics.slice(),
        diagnosticsAttached,
        rounds,
        apiLabel,
        ...(model ? { model } : {}),
        ...(usage ? { usage } : {}),
      };
    };

    const completeRound = async (useTools: boolean): Promise<AiCompletionResult> => {
      const run = (withTools: boolean): Promise<AiCompletionResult> => this.aiGateway.complete({
        namespace: 'support-assistant',
        role: 'supportAssistant',
        ...(presetOverride !== undefined ? { presetOverride } : {}),
        ...(presetId !== undefined ? { presetId } : {}),
        messages,
        signal: request.signal,
        ...(withTools ? { tools: [kbTool], toolChoice: 'auto' } : {}),
      });
      try {
        return await run(useTools);
      } catch (err) {
        // Strict relays reject `tools` with HTTP 400: disable native tools and
        // retry once, falling back to the text <kb_lookup> protocol (d681465c parity).
        if (useTools && nativeToolsEnabled && !request.signal?.aborted && isSupportToolUnsupportedError(err)) {
          nativeToolsEnabled = false;
          this.logger.warn(
            '[SupportAssistant] Native KB tool calling unsupported; falling back to <kb_lookup> text protocol:',
            err instanceof Error ? err.message : String(err),
          );
          return run(false);
        }
        throw err;
      }
    };

    const doComplete = async (useTools: boolean): Promise<AiCompletionResult> => {
      const completion = await completeRound(useTools);
      lastCompletion = completion;
      totalUsage = mergeSupportUsage(totalUsage, completion.usage);
      return completion;
    };

    const loadArticleForId = (id: string): SupportKbArticle | null => {
      const article = this.getKnowledgeArticle(id);
      if (!article) return null;
      if (!consultedSet.has(article.id)) {
        consultedSet.add(article.id);
        consultedTopics.push(article.id);
      }
      if (!loadedArticleById.has(article.id)) loadedArticleById.set(article.id, article);
      return article;
    };

    const buildNativeReceipts = (
      perCallIds: readonly (readonly string[])[],
    ): string[] => {
      const validIds = topicIndex.map(topic => topic.id).join(', ');
      return perCallIds.map((ids) => {
        const parts: string[] = [];
        const unknownIds: string[] = [];
        const seenInReceipt = new Set<string>();
        for (const id of ids) {
          const article = this.getKnowledgeArticle(id);
          if (!article) {
            unknownIds.push(id);
            continue;
          }
          if (seenInReceipt.has(article.id)) continue;
          seenInReceipt.add(article.id);
          const wasLoaded = loadedArticleById.has(article.id);
          loadArticleForId(id);
          if (wasLoaded) {
            parts.push(`专题「${article.title}」（${article.id}）此前已调阅并位于上下文中，请直接参考已有内容或改查其他专题。`);
          } else {
            parts.push(formatArticleBlock(article));
          }
        }
        if (unknownIds.length > 0) {
          parts.push(`未找到专题 ID：${unknownIds.join(', ')}。有效专题 ID 为：${validIds}。`);
        }
        if (parts.length === 0) {
          parts.push(`未指定有效专题 ID。有效专题 ID 为：${validIds}。`);
        }
        return parts.join('\n\n');
      });
    };

    const pushNativeTurn = (
      rawReply: string,
      calls: readonly AiToolCall[],
      receipts: readonly string[],
      finalGuidance: boolean,
    ): void => {
      const guidance = finalGuidance
        ? '\n\n知识库查阅已达上限，请直接根据以上已调阅资料向用户输出最终回复，不要再继续调阅。'
        : '\n\nPlease answer the user question now (or request additional topics if strictly necessary).';
      const callIds = calls.map(call => call.id);
      const useStructured = callIds.every(id => typeof id === 'string' && id.length > 0 && !seenCallIds.has(id))
        && new Set(callIds).size === callIds.length;
      if (useStructured) {
        callIds.forEach(id => seenCallIds.add(id as string));
        messages.push({ role: 'assistant', content: rawReply, toolCalls: calls });
        calls.forEach((call, idx) => {
          messages.push({
            role: 'user',
            content: idx === calls.length - 1 ? `${receipts[idx] ?? ''}${guidance}` : (receipts[idx] ?? ''),
            toolCallId: call.id,
          });
        });
        return;
      }
      messages.push({
        role: 'assistant',
        content: rawReply || `调用 ${SUPPORT_KB_TOOL_NAME} 查阅知识库。`,
      });
      messages.push({
        role: 'user',
        content: `【知识库调阅结果】\n${receipts.join('\n\n')}${guidance}`,
      });
    };

    const normalizeNativeCalls = (completion: AiCompletionResult): AiToolCall[] => {
      const normalized: AiToolCall[] = [];
      for (const call of completion.toolCalls ?? []) {
        const name = call.name || call.function?.name || '';
        if (name !== SUPPORT_KB_TOOL_NAME) continue;
        const args = call.arguments || call.function?.arguments || '{}';
        normalized.push({
          ...(call.id ? { id: call.id } : {}),
          type: 'function',
          name,
          arguments: args,
          function: { name, arguments: args },
        });
      }
      return normalized;
    };

    try {
      for (let round = 0; round <= this.maxToolRounds; round += 1) {
        rounds = round + 1;
        const completion = await doComplete(nativeToolsEnabled);

        const rawReply = completion.content ?? '';
        const stripped = stripLookupTags(rawReply);
        const nativeCalls = normalizeNativeCalls(completion);

        if (nativeCalls.length > 0) {
          const perCallIds = nativeCalls.map(call => parseSupportKbToolArgs(call.arguments));
          const receipts = buildNativeReceipts(perCallIds);
          if (round >= this.maxToolRounds) {
            // Lookup budget spent: deliver receipts, then one tool-free summary round.
            pushNativeTurn(rawReply, nativeCalls, receipts, true);
            rounds += 1;
            const summary = await doComplete(false);
            const summaryReply = stripLookupTags(summary.content ?? '');
            if (summaryReply) return buildResult(summaryReply);
            const topicHint = consultedTopics.length > 0
              ? `已查阅专题：${consultedTopics.join('、')}。`
              : '';
            return buildResult(`${topicHint}模型未给出总结，请重试。`);
          }
          pushNativeTurn(rawReply, nativeCalls, receipts, false);
          continue;
        }

        const requestedIds = parseLookupTopicsFromResponse(rawReply);

        if (requestedIds.length === 0) {
          return buildResult(stripped || '（模型未返回正文，请重试。）');
        }

        if (round >= this.maxToolRounds) {
          // Lookup budget spent: one forced summary round without lookup tags.
          if (stripped) return buildResult(stripped);
          messages.push({ role: 'assistant', content: rawReply });
          messages.push({
            role: 'user',
            content: '知识库查阅已达上限。请勿再输出 <kb_lookup> 或 lookup JSON；直接基于已加载的文章与上方对话，用简短文字回答原问题；若信息不足，请明确说明不足之处。',
          });
          rounds += 1;
          const summary = await doComplete(false);
          const summaryReply = stripLookupTags(summary.content ?? '');
          if (summaryReply) return buildResult(summaryReply);
          const topicHint = consultedTopics.length > 0
            ? `已查阅专题：${consultedTopics.join('、')}。`
            : '';
          return buildResult(`${topicHint}模型未给出总结，请重试。`);
        }

        const loadedArticles: SupportKbArticle[] = [];
        const unknownIds: string[] = [];
        let sawNewTopic = false;

        for (const id of requestedIds) {
          const canonicalId = resolveSupportKbTopicId(id);
          if (consultedSet.has(canonicalId) || attemptedMissingSet.has(canonicalId)) {
            continue;
          }
          const article = this.getKnowledgeArticle(id);
          if (article) {
            consultedSet.add(article.id);
            consultedTopics.push(article.id);
            if (!loadedArticleById.has(article.id)) loadedArticleById.set(article.id, article);
            loadedArticles.push(article);
            sawNewTopic = true;
          } else {
            attemptedMissingSet.add(canonicalId);
            unknownIds.push(id);
            sawNewTopic = true;
          }
        }

        if (!sawNewTopic) {
          return buildResult(stripped || '（模型未返回正文，请重试。）');
        }

        messages.push({ role: 'assistant', content: rawReply });
        const contextParts: string[] = [];
        if (loadedArticles.length > 0) {
          contextParts.push('Loaded knowledge base articles:');
          for (const article of loadedArticles) {
            contextParts.push(formatArticleBlock(article));
          }
        }
        if (unknownIds.length > 0) {
          contextParts.push(`Unknown topic IDs (not found): ${unknownIds.join(', ')}`);
        }
        contextParts.push('Please answer the user question now (or request additional topics if strictly necessary).');
        messages.push({ role: 'user', content: contextParts.join('\n\n') });
      }

      return buildResult('模型未给出总结，请重试。');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('[SupportAssistant] ask failed:', message);
      const failedUsage = accumulatedUsage();
      const failedModel = completionModel();
      const failed: SupportChatTurnResultWithMeta = {
        ok: false,
        reply: '',
        consultedTopics: consultedTopics.slice(),
        diagnosticsAttached,
        rounds,
        apiLabel,
        ...(failedModel ? { model: failedModel } : {}),
        ...(failedUsage ? { usage: failedUsage } : {}),
        error: message,
      };
      return failed;
    }
  }

  /**
   * Connection test aligned to the UI result shape: `reply` carries the
   * model's actual reply text; `note` stays a short human summary (no
   * duplicated latency text).
   */
  async testConnection(signal?: AbortSignal): Promise<SupportConnectionTestResult> {
    const supportSettings = this.getSettings();
    let preset: ApiPresetConfig | undefined;
    if (supportSettings.apiSource === 'custom') {
      const customCfg = supportSettings.customApiConfig;
      if (!customCfg.url.trim() || !customCfg.model.trim()) {
        return {
          ok: false, latencyMs: 0, elapsedMs: 0, model: '',
          reply: '', note: '请填写独立 API 的接口地址与模型名。',
          error: '请填写独立 API 的接口地址与模型名。',
        };
      }
      preset = {
        id: '__support_custom__',
        name: 'Support Assistant Custom',
        protocol: protocolFromSupportFormat(customCfg.customApiFormat),
        endpoint: customCfg.url,
        apiKey: customCfg.apiKey,
        model: customCfg.model,
        customApiFormat: customCfg.customApiFormat,
        sendChannel: customCfg.sendChannel === 'direct' ? 'direct' : 'tavern',
        stream: false,
        reasoningEffort: 'auto',
        temperature: customCfg.temperature,
        maxTokens: customCfg.maxTokens,
        contextLimitTokens: 0,
        maxConcurrency: 0,
        rateLimitRpm: 0,
        customHeaders: {},
        extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
      };
    } else {
      const presetName = supportSettings.apiPresetName.trim();
      const presets = this.settings?.getActiveProfile().apiPresets ?? [];
      const found = presetName
        ? presets.find((candidate) => candidate.id === presetName || candidate.name === presetName)
        : presets.length === 1
          ? presets[0]
          : undefined;
      if (!found) {
        const error = presetName
          ? `所选 API 预设「${presetName}」已不存在，请重新选择。`
          : '尚未配置可用 API 预设。';
        return { ok: false, latencyMs: 0, elapsedMs: 0, model: '', reply: '', note: error, error };
      }
      preset = found;
    }

    try {
      const result = await this.aiGateway.testConnection(preset, signal);
      const reply = (result.reply ?? '').trim();
      const latencyMs = Math.max(0, Math.trunc(result.latencyMs));
      if (!result.ok) {
        const error = result.error ?? '连接失败。';
        return {
          ok: false, latencyMs, elapsedMs: latencyMs,
          model: result.model || preset.model, reply, note: error, error,
        };
      }
      return {
        ok: true, latencyMs, elapsedMs: latencyMs,
        model: result.model || preset.model,
        reply: reply || '连接成功',
        note: '连接正常',
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { ok: false, latencyMs: 0, elapsedMs: 0, model: preset.model, reply: '', note: error, error };
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
  }
}
