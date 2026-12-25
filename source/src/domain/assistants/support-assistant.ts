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
import { getSupportKbArticle, listSupportKbTopics } from './support-knowledge-base';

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

/** Builds the support system prompt (product identity + intentional baseline directive + KB protocol). */
export function buildSupportSystemPrompt(topics: readonly SupportKbTopicMeta[]): string {
  return [
    'You are the UnbirthDB vnext Product Support Assistant.',
    SUPPORT_JPL_SPEC_DIRECTIVE,
    'Answer user questions accurately using the UnbirthDB knowledge base.',
    'Below is ONLY the compact topic index. Do NOT guess undocumented details.',
    'If you need full documentation for one or more topics, emit:',
    '<kb_lookup>topic_id_1, topic_id_2</kb_lookup>',
    'or a JSON object: {"lookup_topics": ["topic_id_1", "topic_id_2"]}.',
    'The system will load ONLY the requested articles and ask you to continue.',
    'Once you have the needed information, provide a clear, concise final answer without <kb_lookup> tags.',
    '',
    'Knowledge base topic index:',
    formatTopicIndex(topics),
  ].join('\n');
}

function parseLookupTopicsFromResponse(content: string): string[] {
  const requested: string[] = [];
  const seen = new Set<string>();
  const addId = (rawId: string): void => {
    const id = rawId.trim().replace(/^['"`]|['"`]$/g, '').toLowerCase();
    if (!id || seen.has(id)) return;
    seen.add(id);
    requested.push(id);
  };

  // Format 1: <kb_lookup>topic_a, topic_b</kb_lookup>
  const tagRegex = /<kb_lookup>([\s\S]*?)<\/kb_lookup>/gi;
  let tagMatch: RegExpExecArray | null = tagRegex.exec(content);
  while (tagMatch !== null) {
    const body = tagMatch[1] ?? '';
    for (const part of body.split(/[\s,;]+/)) {
      addId(part);
    }
    tagMatch = tagRegex.exec(content);
  }

  // Format 2: JSON object {"lookup_topics": [...]} (raw or fenced)
  const jsonCandidates: string[] = [];
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null = fencedRegex.exec(content);
  while (fenceMatch !== null) {
    if (fenceMatch[1]) jsonCandidates.push(fenceMatch[1].trim());
    fenceMatch = fencedRegex.exec(content);
  }
  const trimmed = content.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    jsonCandidates.push(trimmed);
  }

  for (const candidate of jsonCandidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed) && Array.isArray(parsed.lookup_topics)) {
        for (const item of parsed.lookup_topics) {
          if (typeof item === 'string') {
            addId(item);
          }
        }
      }
    } catch {
      // Ignore non-JSON fences or prose.
    }
  }

  return requested;
}

/** Removes `<kb_lookup>` blocks plus bare/fenced JSON lookup objects. */
export function stripLookupTags(content: string): string {
  let result = content.replace(/<kb_lookup>[\s\S]*?<\/kb_lookup>/gi, '');
  result = result.replace(/```(?:json)?\s*\{[\s\S]*?"lookup_topics"[\s\S]*?\}\s*```/gi, '');
  result = result.replace(/\{[^{}]*"lookup_topics"[^{}]*\}/g, '');
  return result.trim();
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
  readonly usage?: AiUsageMetadata;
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
    const messages: AiChatMessage[] = [
      { role: 'system', content: buildSupportSystemPrompt(topicIndex) },
    ];

    if (request.history) {
      for (const turn of request.history) {
        const text = turn.content.trim();
        if (!text) continue;
        messages.push({ role: turn.role, content: text });
      }
    }

    let diagnosticsAttached = false;
    let userPrompt = question;
    if (supportSettings.includeDiagnostics && request.diagnosticsProvider) {
      try {
        const rawDiagnostics = request.diagnosticsProvider();
        const redacted = redactDiagnosticsForSupport(rawDiagnostics);
        userPrompt = [
          question,
          '',
          'Attached redacted diagnostics snapshot (JSON):',
          JSON.stringify(redacted, null, 2),
        ].join('\n');
        diagnosticsAttached = true;
      } catch (diagErr) {
        const msg = diagErr instanceof Error ? diagErr.message : String(diagErr);
        this.logger.warn('[SupportAssistant] Failed to collect diagnostics snapshot:', msg);
      }
    }

    messages.push({ role: 'user', content: userPrompt });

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

    const buildResult = (reply: string): SupportChatTurnResultWithMeta => ({
      ok: true,
      reply,
      consultedTopics: consultedTopics.slice(),
      diagnosticsAttached,
      rounds,
      apiLabel,
      ...(lastCompletion?.model ? { model: lastCompletion.model } : {}),
      ...(lastCompletion?.usage ? { usage: lastCompletion.usage } : {}),
    });

    try {
      for (let round = 0; round <= this.maxToolRounds; round += 1) {
        rounds = round + 1;
        const completion = await this.aiGateway.complete({
          namespace: 'support-assistant',
          role: 'supportAssistant',
          ...(presetOverride !== undefined ? { presetOverride } : {}),
          ...(presetId !== undefined ? { presetId } : {}),
          messages,
          signal: request.signal,
        });
        lastCompletion = completion;

        const rawReply = completion.content ?? '';
        const requestedIds = parseLookupTopicsFromResponse(rawReply);
        const stripped = stripLookupTags(rawReply);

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
          const summary = await this.aiGateway.complete({
            namespace: 'support-assistant',
            role: 'supportAssistant',
            ...(presetOverride !== undefined ? { presetOverride } : {}),
            ...(presetId !== undefined ? { presetId } : {}),
            messages,
            signal: request.signal,
          });
          lastCompletion = summary;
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
          if (consultedSet.has(id) || attemptedMissingSet.has(id)) {
            continue;
          }
          const article = this.getKnowledgeArticle(id);
          if (article) {
            consultedSet.add(article.id);
            consultedTopics.push(article.id);
            loadedArticles.push(article);
            sawNewTopic = true;
          } else {
            attemptedMissingSet.add(id);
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
      const failed: SupportChatTurnResultWithMeta = {
        ok: false,
        reply: '',
        consultedTopics: consultedTopics.slice(),
        diagnosticsAttached,
        rounds,
        apiLabel,
        ...(lastCompletion?.model ? { model: lastCompletion.model } : {}),
        ...(lastCompletion?.usage ? { usage: lastCompletion.usage } : {}),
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
