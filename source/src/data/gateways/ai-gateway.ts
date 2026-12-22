/**
 * Low-level AI transport gateway.
 *
 * Owns direct HTTP completion calls (OpenAI-compatible, OpenAI Responses,
 * Anthropic Messages, Gemini generateContent / Interactions), host-mediated
 * Tavern completions, model-list probing, and SSE accumulation.
 * No settings lookup, logging, or prompt knowledge lives here.
 */

import type { AiTokenUsage, AiToolCall, ChatCompletionMessage, FetchModelsResult } from '../../core/types/ai';
import { getAbortReason, isAbortError, throwIfAborted } from '../../core/utils/abort';
import { maskSensitiveText } from '../../core/utils/logger';

// ── Errors ────────────────────────────────────────────────────────────────

export type AiGatewayErrorKind =
  | 'http'
  | 'provider'
  | 'network'
  | 'invalid_request'
  | 'invalid_response'
  | 'incomplete'
  | 'empty_response'
  | 'host_unavailable';

export interface AiGatewayErrorOptions {
  kind: AiGatewayErrorKind;
  message: string;
  endpoint?: string;
  httpStatus?: number | null;
  providerCode?: string | null;
  providerMessage?: string | null;
  bodyText?: string;
  retryAfterMs?: number | null;
}

export class AiGatewayError extends Error {
  readonly kind: AiGatewayErrorKind;
  readonly endpoint: string;
  readonly httpStatus: number | null;
  readonly providerCode: string | null;
  readonly providerMessage: string | null;
  readonly bodyText: string;
  readonly retryAfterMs: number | null;

  constructor(options: AiGatewayErrorOptions) {
    super(options.message);
    this.name = 'AiGatewayError';
    this.kind = options.kind;
    this.endpoint = options.endpoint ?? '';
    this.httpStatus = options.httpStatus ?? null;
    this.providerCode = options.providerCode ?? null;
    this.providerMessage = options.providerMessage ?? null;
    this.bodyText = options.bodyText ?? '';
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export function isAiGatewayError(value: unknown): value is AiGatewayError {
  return value instanceof AiGatewayError;
}

// ── Public types ──────────────────────────────────────────────────────────

export type DirectApiProtocol =
  | 'openai_compat'
  | 'openai_responses'
  | 'claude_messages'
  | 'gemini_generate_content'
  | 'gemini_interactions';

export interface AiCompletionTransportResult {
  text: string;
  reasoningText: string;
  toolCalls: AiToolCall[];
  finishReason?: string;
  /** Upstream reported a truncation/refusal reason; partial output is not returned as success. */
  truncated: boolean;
  usage?: AiTokenUsage;
  model?: string;
  rawText: string;
  /** HTTP status; absent for host-mediated Tavern completions. */
  httpStatus?: number;
  streamed: boolean;
  durationMs: number;
}

export interface TavernCompletionOptions {
  generationId?: string;
  shouldStream?: boolean;
  shouldSilence?: boolean;
  orderedPrompts?: unknown[];
  [key: string]: unknown;
}

// ── Shared helpers ────────────────────────────────────────────────────────

const MAX_UPSTREAM_ERROR_CHARS = 2048;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sanitizeForDisplay(raw: unknown): string {
  const text = maskSensitiveText(String(raw ?? ''));
  return text.length > MAX_UPSTREAM_ERROR_CHARS ? `${text.slice(0, MAX_UPSTREAM_ERROR_CHARS - 1)}…` : text;
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        const record = asRecord(part);
        return record && typeof record.text === 'string' ? record.text : '';
      })
      .join('');
  }
  return content == null ? '' : String(content);
}

function parseArguments(raw: unknown): Record<string, unknown> {
  if (asRecord(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return asRecord(parsed) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

function pathnameOf(endpoint: string): string {
  const raw = String(endpoint ?? '').trim();
  try {
    return new URL(raw, 'http://localhost').pathname;
  } catch {
    return raw.split(/[?#]/)[0] ?? raw;
  }
}

function stripTrailingSlashes(url: string): string {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

function appendPath(base: string, suffix: string): string {
  return `${stripTrailingSlashes(base)}/${suffix.replace(/^\/+/, '')}`;
}

function appendGoogleApiPath(base: string, suffix: string): string {
  const root = stripTrailingSlashes(base);
  const path = suffix.replace(/^\/+/, '');
  return /\/v1(?:beta)?$/i.test(pathnameOf(root)) ? `${root}/${path}` : `${root}/v1beta/${path}`;
}

function ensureSseAltQuery(url: string): string {
  if (/[?&]alt=sse(?:&|$)/i.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}alt=sse`;
}

function parseRetryAfterMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? Math.max(0, parsed - Date.now()) : null;
}

async function readResponseText(response: Response, signal?: AbortSignal | null): Promise<string> {
  if (signal?.aborted) throw getAbortReason(signal);
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    return await response.text();
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      if (signal?.aborted) throw getAbortReason(signal);
      const { done, value } = await reader.read();
      if (done) break;
      if (signal?.aborted) throw getAbortReason(signal);
      text += typeof value === 'string' ? value : value ? decoder.decode(value, { stream: true }) : '';
    }
    return text + decoder.decode();
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // Cancel failures must not mask the read error.
    }
    if (signal?.aborted) throw getAbortReason(signal);
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock release is best-effort.
    }
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | null | undefined, onAbort?: () => void): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch((): void => undefined);
    onAbort?.();
    return Promise.reject(getAbortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      try {
        signal.removeEventListener('abort', handleAbort);
      } catch {
        // Incomplete signal shims may not support removal.
      }
    };
    const handleAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        onAbort?.();
      } catch {
        // Abort side effects must not block rejection.
      }
      reject(getAbortReason(signal));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

// ── Protocol detection & endpoint resolution ──────────────────────────────

export function detectDirectProtocol(endpoint: string): DirectApiProtocol {
  const path = pathnameOf(endpoint).toLowerCase();
  if (/\/messages\/?$/.test(path)) return 'claude_messages';
  if (/:(?:stream)?generatecontent$/.test(path)) return 'gemini_generate_content';
  if (/\/interactions\/?$/.test(path)) return 'gemini_interactions';
  if (/\/responses\/?$/.test(path)) return 'openai_responses';
  return 'openai_compat';
}

export function resolveDirectEndpoint(
  endpoint: string,
  protocol: DirectApiProtocol,
  payload?: Record<string, unknown>,
): string {
  const raw = String(endpoint ?? '').trim();
  if (!raw) throw new AiGatewayError({ kind: 'invalid_request', message: 'API 端点地址为空。' });
  const path = pathnameOf(raw).toLowerCase();
  const stream = payload?.stream === true;

  switch (protocol) {
    case 'openai_responses':
      return /\/responses\/?$/.test(path) ? raw : appendPath(raw, 'responses');
    case 'claude_messages':
      return /\/messages\/?$/.test(path) ? raw : appendPath(raw, 'messages');
    case 'gemini_interactions':
      if (/\/interactions\/?$/.test(path)) return raw;
      return appendGoogleApiPath(raw, 'interactions');
    case 'gemini_generate_content': {
      if (/:(?:stream)?generatecontent$/i.test(path)) {
        let url = raw;
        if (stream && /:generatecontent$/i.test(path.split('?')[0] ?? path)) {
          url = url.replace(/:generateContent(?=[?#]|$)/i, ':streamGenerateContent');
        }
        return stream ? ensureSseAltQuery(url) : url;
      }
      const model = String(payload?.model ?? '').trim().replace(/^models\//, '');
      if (!model) {
        throw new AiGatewayError({ kind: 'invalid_request', message: 'Gemini 请求需要 model。', endpoint: raw });
      }
      const base = stripTrailingSlashes(raw);
      const method = stream ? 'streamGenerateContent' : 'generateContent';
      const suffix = stream ? `${method}?alt=sse` : method;
      if (/\/models$/i.test(pathnameOf(base))) return `${base}/${model}:${suffix}`;
      return appendGoogleApiPath(base, `models/${model}:${suffix}`);
    }
    default:
      return /\/chat\/completions\/?$/.test(path) ? raw : appendPath(raw, 'chat/completions');
  }
}

// ── Request body builders ─────────────────────────────────────────────────

const OPENAI_ONLY_KEYS = [
  'messages',
  'model',
  'max_tokens',
  'max_completion_tokens',
  'temperature',
  'top_p',
  'top_k',
  'stream',
  'stream_options',
  'tools',
  'tool_choice',
  'reasoning_effort',
  'response_format',
  'presence_penalty',
  'frequency_penalty',
  'stop',
];

function mapClaudeToolChoice(choice: unknown): unknown {
  if (choice === 'auto') return { type: 'auto' };
  if (choice === 'required') return { type: 'any' };
  if (choice === 'none') return { type: 'none' };
  const record = asRecord(choice);
  const fn = record && asRecord(record.function);
  if (record?.type === 'function' && fn && typeof fn.name === 'string') {
    return { type: 'tool', name: fn.name };
  }
  return choice;
}

function toClaudeBlocks(content: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(content)) {
    const blocks: Array<Record<string, unknown>> = [];
    for (const part of content) {
      if (typeof part === 'string') {
        if (part) blocks.push({ type: 'text', text: part });
      } else {
        const record = asRecord(part);
        if (record) blocks.push({ ...record });
      }
    }
    return blocks;
  }
  const text = textOfContent(content);
  return text ? [{ type: 'text', text }] : [];
}

/** Converts a generic chat payload (messages/model/max_tokens/...) into Anthropic Messages shape. */
export function buildClaudeRequestBody(payload: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (OPENAI_ONLY_KEYS.includes(key) || key === 'system') continue;
    body[key] = value;
  }
  if (payload.model !== undefined) body.model = payload.model;
  if (payload.max_tokens !== undefined) body.max_tokens = payload.max_tokens;
  else if (payload.max_completion_tokens !== undefined) body.max_tokens = payload.max_completion_tokens;
  if (payload.stream !== undefined) body.stream = payload.stream === true;
  if (typeof payload.temperature === 'number') body.temperature = payload.temperature;
  if (typeof payload.top_p === 'number') body.top_p = payload.top_p;
  if (
    payload.reasoning_effort !== undefined
    && payload.reasoning_effort !== false
    && payload.output_config === undefined
  ) {
    body.output_config = { effort: payload.reasoning_effort };
  }
  if (Array.isArray(payload.tools)) {
    body.tools = payload.tools.map((tool) => {
      const record = asRecord(tool);
      const fn = record && asRecord(record.function);
      if (!fn) return tool;
      return {
        name: fn.name,
        description: fn.description ?? '',
        input_schema: fn.parameters ?? { type: 'object' },
      };
    });
  }
  if (payload.tool_choice !== undefined) body.tool_choice = mapClaudeToolChoice(payload.tool_choice);

  const systemBlocks: Array<Record<string, unknown>> = [];
  if (typeof payload.system === 'string' && payload.system) {
    systemBlocks.push({ type: 'text', text: payload.system });
  } else if (Array.isArray(payload.system)) {
    for (const block of payload.system) {
      if (typeof block === 'string') {
        if (block) systemBlocks.push({ type: 'text', text: block });
      } else {
        const record = asRecord(block);
        if (record) systemBlocks.push({ ...record });
      }
    }
  }

  const merged: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];
  const pushMerged = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>): void => {
    if (!blocks.length) return;
    const last = merged[merged.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else merged.push({ role, content: [...blocks] });
  };

  const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
  for (const raw of rawMessages) {
    const message = asRecord(raw);
    if (!message) continue;
    const role = String(message.role ?? '').toLowerCase();
    const content = message.content;
    if (role === 'system' || role === 'developer') {
      const text = textOfContent(content);
      if (text.trim()) systemBlocks.push({ type: 'text', text });
      continue;
    }
    if (role === 'assistant') {
      const blocks = toClaudeBlocks(content);
      if (Array.isArray(message.tool_calls)) {
        for (const rawCall of message.tool_calls) {
          const call = asRecord(rawCall);
          const fn = call && asRecord(call.function);
          if (!call || !fn || typeof fn.name !== 'string') continue;
          blocks.push({
            type: 'tool_use',
            id: typeof call.id === 'string' ? call.id : '',
            name: fn.name,
            input: parseArguments(fn.arguments),
          });
        }
      }
      pushMerged('assistant', blocks);
    } else if (role === 'tool') {
      pushMerged('user', [{
        type: 'tool_result',
        tool_use_id: typeof message.tool_call_id === 'string' ? message.tool_call_id : '',
        content: textOfContent(content),
      }]);
    } else {
      pushMerged('user', toClaudeBlocks(content));
    }
  }

  if (!merged.length) {
    throw new AiGatewayError({ kind: 'invalid_request', message: 'Claude 直接发送需要至少一条有内容的对话消息。' });
  }
  if (systemBlocks.length) body.system = systemBlocks;
  body.messages = merged;
  return body;
}

/** Converts a generic chat payload into OpenAI Responses shape; native payloads pass through. */
export function buildResponsesRequestBody(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload.input !== undefined) return { ...payload };
  const body: Record<string, unknown> = { ...payload };
  delete body.messages;
  delete body.max_tokens;
  delete body.reasoning_effort;
  const input: Array<Record<string, unknown>> = [];
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
  for (const raw of rawMessages) {
    const message = asRecord(raw);
    if (!message) continue;
    const text = textOfContent(message.content);
    if (!text) continue;
    const role = String(message.role ?? '').toLowerCase();
    input.push({
      role: role === 'system' || role === 'developer' ? 'developer' : role === 'assistant' ? 'assistant' : 'user',
      content: text,
    });
  }
  body.input = input;
  if (payload.max_tokens !== undefined && payload.max_output_tokens === undefined) {
    body.max_output_tokens = payload.max_tokens;
  }
  if (payload.reasoning_effort !== undefined && payload.reasoning === undefined) {
    body.reasoning = { effort: payload.reasoning_effort };
  }
  if (Array.isArray(payload.tools)) {
    body.tools = payload.tools.map((tool) => {
      const record = asRecord(tool);
      const fn = record && asRecord(record.function);
      if (!fn) return tool;
      return {
        type: 'function',
        name: fn.name,
        description: fn.description ?? '',
        parameters: fn.parameters ?? { type: 'object' },
      };
    });
  }
  if (payload.tool_choice !== undefined) {
    const record = asRecord(payload.tool_choice);
    const fn = record && asRecord(record.function);
    if (record?.type === 'function' && fn && typeof fn.name === 'string') {
      body.tool_choice = { type: 'function', name: fn.name };
    }
  }
  return body;
}

/** Converts a generic chat payload into Gemini generateContent shape; native payloads pass through. */
export function buildGeminiRequestBody(payload: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(payload.contents)) {
    const native: Record<string, unknown> = { ...payload };
    delete native.model;
    delete native.stream;
    delete native.stream_options;
    return native;
  }
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
  const systemTexts: string[] = [];
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];

  for (const raw of rawMessages) {
    const message = asRecord(raw);
    if (!message) continue;
    const role = String(message.role ?? '').toLowerCase();
    const text = textOfContent(message.content);
    if (role === 'system' || role === 'developer') {
      if (text.trim()) systemTexts.push(text);
      continue;
    }
    const parts: Array<Record<string, unknown>> = text ? [{ text }] : [];
    if (role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const rawCall of message.tool_calls) {
        const call = asRecord(rawCall);
        const fn = call && asRecord(call.function);
        if (!fn || typeof fn.name !== 'string') continue;
        parts.push({ functionCall: { name: fn.name, args: parseArguments(fn.arguments) } });
      }
    }
    if (role === 'tool') {
      const name = typeof message.name === 'string' ? message.name : '';
      parts.splice(0, parts.length, { functionResponse: { name, response: { result: text } } });
    }
    if (!parts.length) continue;
    const geminiRole = role === 'assistant' ? 'model' : 'user';
    const last = contents[contents.length - 1];
    if (last && last.role === geminiRole) last.parts.push(...parts);
    else contents.push({ role: geminiRole, parts });
  }
  if (!contents.length) contents.push({ role: 'user', parts: [{ text: '' }] });

  const generationConfig: Record<string, unknown> = {
    ...(asRecord(payload.generationConfig) ?? {}),
  };
  const maxTokens = payload.max_tokens ?? payload.max_output_tokens;
  if (maxTokens !== undefined && generationConfig.maxOutputTokens === undefined) {
    generationConfig.maxOutputTokens = maxTokens;
  }
  if (payload.temperature !== undefined && generationConfig.temperature === undefined) {
    generationConfig.temperature = payload.temperature;
  }
  if (payload.top_p !== undefined && generationConfig.topP === undefined) {
    generationConfig.topP = payload.top_p;
  }
  if (payload.top_k !== undefined && generationConfig.topK === undefined) {
    generationConfig.topK = payload.top_k;
  }

  const body: Record<string, unknown> = { contents, generationConfig };
  if (systemTexts.length) body.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] };
  if (Array.isArray(payload.safetySettings)) body.safetySettings = payload.safetySettings;
  if (payload.cachedContent !== undefined) body.cachedContent = payload.cachedContent;
  if (Array.isArray(payload.tools)) {
    const declarations = payload.tools
      .map((tool): Record<string, unknown> | null => {
        const record = asRecord(tool);
        const fn = record && asRecord(record.function);
        if (!fn || typeof fn.name !== 'string') return null;
        return {
          name: fn.name,
          description: fn.description ?? '',
          parameters: fn.parameters ?? { type: 'object' },
        };
      })
      .filter((item): item is Record<string, unknown> => Boolean(item));
    if (declarations.length) body.tools = [{ functionDeclarations: declarations }];
  }
  if (payload.tool_choice !== undefined) {
    const choice = payload.tool_choice;
    const record = asRecord(choice);
    const fn = record && asRecord(record.function);
    let config: Record<string, unknown> | null = null;
    if (choice === 'none') config = { mode: 'NONE' };
    else if (choice === 'required') config = { mode: 'ANY' };
    else if (choice === 'auto') config = { mode: 'AUTO' };
    else if (record?.type === 'function' && fn && typeof fn.name === 'string') {
      config = { mode: 'ANY', allowedFunctionNames: [fn.name] };
    }
    if (config) body.toolConfig = { functionCallingConfig: config };
  }
  return body;
}

function buildInteractionsRequestBody(payload: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(payload.input)) return { ...payload };
  const systemParts: string[] = [];
  const input: Array<Record<string, unknown>> = [];
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
  for (const raw of rawMessages) {
    const message = asRecord(raw);
    if (!message) continue;
    const text = textOfContent(message.content);
    const role = String(message.role ?? '').toLowerCase();
    if (role === 'system' || role === 'developer') {
      if (text.trim()) systemParts.push(text.trim());
    } else if (!text) {
      continue;
    } else if (role === 'assistant') {
      input.push({ type: 'model_output', content: [{ type: 'text', text }] });
    } else {
      input.push({ type: 'user_input', content: [{ type: 'text', text }] });
    }
  }
  const body: Record<string, unknown> = {
    model: payload.model,
    input,
    stream: payload.stream === true,
    store: false,
  };
  if (systemParts.length) body.system_instruction = systemParts.join('\n\n');
  const maxTokens = payload.max_tokens ?? payload.max_output_tokens;
  const generationConfig: Record<string, unknown> = {};
  if (typeof maxTokens === 'number' && maxTokens > 0) generationConfig.max_output_tokens = maxTokens;
  if (Object.keys(generationConfig).length) body.generation_config = generationConfig;
  return body;
}

function buildRequestBody(protocol: DirectApiProtocol, payload: Record<string, unknown>): Record<string, unknown> {
  switch (protocol) {
    case 'openai_responses':
      return buildResponsesRequestBody(payload);
    case 'claude_messages':
      return buildClaudeRequestBody(payload);
    case 'gemini_generate_content':
      return buildGeminiRequestBody(payload);
    case 'gemini_interactions':
      return buildInteractionsRequestBody(payload);
    default:
      return { ...payload };
  }
}

// ── Response parsing ──────────────────────────────────────────────────────

interface ParsedCompletion {
  text: string;
  reasoningText: string;
  toolCalls: AiToolCall[];
  finishReason?: string;
  truncated: boolean;
  usage?: AiTokenUsage;
  model?: string;
}

export interface ProviderErrorInfo {
  code: string | null;
  message: string;
}

export function extractProviderError(payload: unknown): ProviderErrorInfo | null {
  const record = asRecord(payload);
  if (!record) return null;
  const nested = asRecord(record.response);
  const error = record.error ?? nested?.error;
  const failed = record.type === 'error'
    || record.type === 'response.failed'
    || record.event_type === 'error'
    || record.status === 'failed'
    || record.object === 'error';
  if (!error && !failed) return null;
  const errorRecord = asRecord(error);
  const messageSource = errorRecord?.message
    ?? (typeof error === 'string' ? error : undefined)
    ?? record.message
    ?? nested?.message;
  const codeSource = errorRecord?.code
    ?? errorRecord?.type
    ?? (typeof record.code === 'string' ? record.code : undefined);
  const message = typeof messageSource === 'string' && messageSource.trim()
    ? messageSource.trim()
    : error ? JSON.stringify(error) : '模型服务返回了错误。';
  return { code: codeSource != null ? String(codeSource) : null, message };
}

export function extractUsage(raw: unknown): AiTokenUsage | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const toInt = (value: unknown): number | undefined => (
    typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0
      ? value
      : undefined
  );
  const first = (...values: unknown[]): number | undefined => {
    for (const value of values) {
      const count = toInt(value);
      if (count !== undefined) return count;
    }
    return undefined;
  };
  const usage: AiTokenUsage = {};
  const promptTokens = first(record.prompt_tokens, record.input_tokens, record.promptTokenCount, record.total_input_tokens);
  const completionTokens = first(record.completion_tokens, record.output_tokens, record.candidatesTokenCount, record.total_output_tokens);
  const cachedTokens = first(
    asRecord(record.prompt_tokens_details)?.cached_tokens,
    asRecord(record.input_tokens_details)?.cached_tokens,
    record.cache_read_input_tokens,
    record.prompt_cache_hit_tokens,
    record.cachedContentTokenCount,
  );
  const cacheWriteTokens = first(
    record.cache_creation_input_tokens,
    record.cache_write_input_tokens,
    record.cache_write_tokens,
  );
  if (promptTokens !== undefined) usage.promptTokens = promptTokens;
  if (completionTokens !== undefined) usage.completionTokens = completionTokens;
  if (cachedTokens !== undefined) usage.cachedTokens = cachedTokens;
  if (cacheWriteTokens !== undefined) usage.cacheWriteTokens = cacheWriteTokens;
  return Object.keys(usage).length ? usage : undefined;
}

function mergeUsage(current: AiTokenUsage | undefined, incoming: AiTokenUsage | undefined): AiTokenUsage | undefined {
  if (!incoming) return current;
  const merged: AiTokenUsage = { ...(current ?? {}) };
  if (incoming.promptTokens !== undefined) merged.promptTokens = incoming.promptTokens;
  if (incoming.completionTokens !== undefined) merged.completionTokens = incoming.completionTokens;
  if (incoming.cachedTokens !== undefined) merged.cachedTokens = incoming.cachedTokens;
  if (incoming.cacheWriteTokens !== undefined) merged.cacheWriteTokens = incoming.cacheWriteTokens;
  return merged;
}

const TRUNCATED_FINISH_REASONS = new Set([
  'length',
  'content_filter',
  'max_tokens',
  'max_output_tokens',
  'model_context_window_exceeded',
  'refusal',
  'safety',
  'recitation',
  'blocklist',
  'prohibited_content',
  'image_safety',
  'image_prohibited_content',
  'image_recitation',
]);

function isTruncatedFinish(finishReason: string | undefined): boolean {
  return Boolean(finishReason) && TRUNCATED_FINISH_REASONS.has(String(finishReason).toLowerCase());
}

function extractOpenAiToolCalls(raw: unknown): AiToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: AiToolCall[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const fn = record && asRecord(record.function);
    if (!record || !fn || typeof fn.name !== 'string' || !fn.name) continue;
    calls.push({
      ...(typeof record.id === 'string' ? { id: record.id } : {}),
      name: fn.name,
      arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    });
  }
  return calls;
}

function parseOpenAiChoices(record: Record<string, unknown>): ParsedCompletion {
  const choices = Array.isArray(record.choices) ? record.choices : [];
  const choice = asRecord(choices[0]);
  const message = asRecord(choice?.message);
  let text = '';
  if (typeof message?.content === 'string') text = message.content;
  else if (Array.isArray(message?.content)) text = textOfContent(message.content);
  let reasoningText = '';
  if (typeof message?.reasoning_content === 'string') reasoningText = message.reasoning_content;
  else if (typeof message?.reasoning === 'string') reasoningText = message.reasoning;
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined;
  return {
    text,
    reasoningText,
    toolCalls: extractOpenAiToolCalls(message?.tool_calls),
    finishReason,
    truncated: isTruncatedFinish(finishReason),
    usage: extractUsage(record.usage),
    model: typeof record.model === 'string' ? record.model : undefined,
  };
}

function parseClaudeMessage(record: Record<string, unknown>): ParsedCompletion {
  let text = '';
  let reasoningText = '';
  const toolCalls: AiToolCall[] = [];
  if (typeof record.content === 'string') {
    text = record.content;
  } else if (Array.isArray(record.content)) {
    for (const rawBlock of record.content) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string') text += block.text;
      else if (block.type === 'thinking' && typeof block.thinking === 'string') reasoningText += block.thinking;
      else if (block.type === 'tool_use' && typeof block.name === 'string') {
        toolCalls.push({
          ...(typeof block.id === 'string' ? { id: block.id } : {}),
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        });
      }
    }
  }
  const finishReason = typeof record.stop_reason === 'string' ? record.stop_reason : undefined;
  return {
    text,
    reasoningText,
    toolCalls,
    finishReason,
    truncated: isTruncatedFinish(finishReason),
    usage: extractUsage(record.usage),
    model: typeof record.model === 'string' ? record.model : undefined,
  };
}

function parseGeminiResponse(record: Record<string, unknown>): ParsedCompletion {
  const candidates = Array.isArray(record.candidates) ? record.candidates : [];
  const candidate = asRecord(candidates[0]);
  const content = asRecord(candidate?.content);
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  let text = '';
  let reasoningText = '';
  const toolCalls: AiToolCall[] = [];
  for (const rawPart of parts) {
    const part = asRecord(rawPart);
    if (!part) continue;
    if (typeof part.text === 'string') {
      if (part.thought === true) reasoningText += part.text;
      else text += part.text;
    } else if (asRecord(part.functionCall)) {
      const call = asRecord(part.functionCall) ?? {};
      if (typeof call.name === 'string') {
        toolCalls.push({
          ...(typeof call.id === 'string' ? { id: call.id } : {}),
          name: call.name,
          arguments: JSON.stringify(call.args ?? {}),
        });
      }
    }
  }
  const finishReason = typeof candidate?.finishReason === 'string' ? candidate.finishReason : undefined;
  const blockReason = asRecord(record.promptFeedback)?.blockReason;
  const blocked = typeof blockReason === 'string' && blockReason !== '' && blockReason !== 'BLOCK_REASON_UNSPECIFIED';
  return {
    text,
    reasoningText,
    toolCalls,
    finishReason: finishReason ?? (blocked ? String(blockReason) : undefined),
    truncated: isTruncatedFinish(finishReason) || blocked,
    usage: extractUsage(record.usageMetadata),
    model: typeof record.modelVersion === 'string' ? record.modelVersion : undefined,
  };
}

function parseResponsesResponse(record: Record<string, unknown>): ParsedCompletion {
  let text = '';
  let reasoningText = '';
  const toolCalls: AiToolCall[] = [];
  const output = Array.isArray(record.output) ? record.output : [];
  for (const rawItem of output) {
    const item = asRecord(rawItem);
    if (!item) continue;
    if (item.type === 'message') {
      const content = Array.isArray(item.content) ? item.content : [];
      for (const rawPart of content) {
        const part = asRecord(rawPart);
        if (!part) continue;
        if (part.type === 'output_text' && typeof part.text === 'string') text += part.text;
        else if (part.type === 'refusal' && typeof part.refusal === 'string') reasoningText += part.refusal;
      }
    } else if (item.type === 'function_call' && typeof item.name === 'string') {
      toolCalls.push({
        ...(typeof item.call_id === 'string' ? { id: item.call_id } : typeof item.id === 'string' ? { id: item.id } : {}),
        name: item.name,
        arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
      });
    }
  }
  if (!text && typeof record.output_text === 'string') text = record.output_text;
  const incompleteDetails = asRecord(record.incomplete_details);
  const incomplete = record.status === 'incomplete';
  const finishReason = incomplete
    ? (typeof incompleteDetails?.reason === 'string' ? incompleteDetails.reason : 'incomplete')
    : typeof record.status === 'string' ? record.status : undefined;
  return {
    text,
    reasoningText,
    toolCalls,
    finishReason,
    truncated: incomplete || isTruncatedFinish(finishReason),
    usage: extractUsage(record.usage),
    model: typeof record.model === 'string' ? record.model : undefined,
  };
}

function parseInteractionsResponse(record: Record<string, unknown>): ParsedCompletion {
  let text = '';
  let reasoningText = '';
  const toolCalls: AiToolCall[] = [];
  const steps = Array.isArray(record.steps)
    ? record.steps
    : Array.isArray(record.outputs) ? record.outputs : [];
  for (const rawStep of steps) {
    const step = asRecord(rawStep);
    if (!step) continue;
    if (step.type === 'model_output') {
      if (typeof step.content === 'string') text += step.content;
      else if (Array.isArray(step.content)) {
        for (const rawBlock of step.content) {
          const block = asRecord(rawBlock);
          if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
          else if (block?.type === 'thought' && typeof block.text === 'string') reasoningText += block.text;
        }
      }
    } else if (step.type === 'text' && typeof step.text === 'string') {
      text += step.text;
    } else if (step.type === 'function_call' && typeof step.name === 'string') {
      toolCalls.push({
        ...(typeof step.id === 'string' ? { id: step.id } : typeof step.call_id === 'string' ? { id: step.call_id } : {}),
        name: step.name,
        arguments: typeof step.arguments === 'string' ? step.arguments : JSON.stringify(step.arguments ?? {}),
      });
    }
  }
  const status = typeof record.status === 'string' ? record.status : undefined;
  const incomplete = status === 'incomplete' || status === 'requires_continuation';
  return {
    text,
    reasoningText,
    toolCalls,
    finishReason: incomplete ? status : undefined,
    truncated: incomplete,
    usage: extractUsage(record.usage),
    model: typeof record.model === 'string' ? record.model : undefined,
  };
}

export function normalizeCompletionPayload(payload: unknown, protocol: DirectApiProtocol): ParsedCompletion {
  const record = asRecord(payload);
  if (!record) {
    const text = typeof payload === 'string' ? payload : '';
    return { text, reasoningText: '', toolCalls: [], truncated: false };
  }
  if (Array.isArray(record.choices)) return parseOpenAiChoices(record);
  if (protocol === 'claude_messages' || Array.isArray(record.content)) return parseClaudeMessage(record);
  if (protocol === 'gemini_generate_content' || Array.isArray(record.candidates)) return parseGeminiResponse(record);
  if (protocol === 'openai_responses' || Array.isArray(record.output)) return parseResponsesResponse(record);
  if (protocol === 'gemini_interactions' || Array.isArray(record.steps)) return parseInteractionsResponse(record);
  if (typeof record.content === 'string') {
    const finishReason = typeof record.stop_reason === 'string' ? record.stop_reason : undefined;
    return {
      text: record.content,
      reasoningText: '',
      toolCalls: [],
      finishReason,
      truncated: isTruncatedFinish(finishReason),
      usage: extractUsage(record.usage),
      model: typeof record.model === 'string' ? record.model : undefined,
    };
  }
  if (typeof record.text === 'string') {
    return { text: record.text, reasoningText: '', toolCalls: [], truncated: false };
  }
  return { text: '', reasoningText: '', toolCalls: [], truncated: false };
}

function parseHttpErrorPayload(rawText: string): ProviderErrorInfo {
  const raw = String(rawText ?? '').trim();
  if (!raw) return { code: null, message: '' };
  try {
    const payload: unknown = JSON.parse(raw);
    const provider = extractProviderError(payload);
    if (provider) return provider;
    const record = asRecord(payload);
    if (record) {
      for (const key of ['message', 'detail', 'msg']) {
        const value = record[key];
        if (typeof value === 'string' && value.trim()) return { code: null, message: value.trim() };
      }
    }
  } catch {
    // Non-JSON body: fall through to raw text.
  }
  return { code: null, message: raw };
}

async function throwHttpError(response: Response, endpoint: string, signal?: AbortSignal | null): Promise<never> {
  let raw = '';
  try {
    raw = await readResponseText(response, signal);
  } catch (error) {
    if (signal?.aborted) throw getAbortReason(signal);
    if (isAbortError(error)) throw error;
    raw = response.statusText;
  }
  const parsed = parseHttpErrorPayload(raw);
  const detail = sanitizeForDisplay(parsed.message || raw || response.statusText || '未知错误');
  throw new AiGatewayError({
    kind: 'http',
    httpStatus: response.status,
    providerCode: parsed.code,
    providerMessage: parsed.message ? sanitizeForDisplay(parsed.message) : null,
    bodyText: sanitizeForDisplay(raw),
    retryAfterMs: parseRetryAfterMs(response.headers?.get?.('Retry-After') ?? null),
    message: `API请求失败: ${response.status} ${detail}`,
    endpoint,
  });
}

function throwProviderError(payload: unknown, endpoint: string, httpStatus: number, rawText: string): never {
  const info = extractProviderError(payload);
  const detail = sanitizeForDisplay(info?.message || '模型服务返回了错误。');
  throw new AiGatewayError({
    kind: 'provider',
    httpStatus,
    providerCode: info?.code ?? null,
    providerMessage: detail,
    bodyText: sanitizeForDisplay(rawText),
    message: `API请求失败: ${detail}`,
    endpoint,
  });
}

function throwIncomplete(finishReason: string | undefined, endpoint: string, httpStatus: number, rawText: string): never {
  const suffix = finishReason ? `（finish_reason: ${finishReason}）` : '';
  throw new AiGatewayError({
    kind: 'incomplete',
    httpStatus,
    bodyText: sanitizeForDisplay(rawText),
    message: `模型响应不完整（因长度限制或安全过滤被截断）${suffix}。`,
    endpoint,
  });
}

// ── SSE accumulation ──────────────────────────────────────────────────────

interface SseToolDraft {
  id?: string;
  name: string;
  arguments: string;
}

interface SseAccumulator {
  text: string;
  reasoningText: string;
  tools: Map<number, SseToolDraft>;
  finishReason?: string;
  truncated: boolean;
  usage?: AiTokenUsage;
  model?: string;
  sawDone: boolean;
}

function addToolDelta(acc: SseAccumulator, index: number, rawCall: unknown): void {
  const call = asRecord(rawCall);
  if (!call) return;
  const draft = acc.tools.get(index) ?? { name: '', arguments: '' };
  if (typeof call.id === 'string') draft.id = call.id;
  const fn = asRecord(call.function);
  if (fn) {
    if (typeof fn.name === 'string') draft.name = fn.name;
    if (typeof fn.arguments === 'string') draft.arguments += fn.arguments;
  }
  acc.tools.set(index, draft);
}

function finishToolDrafts(tools: Map<number, SseToolDraft>): AiToolCall[] {
  return [...tools.entries()]
    .sort(([left], [right]) => left - right)
    .filter(([, draft]) => Boolean(draft.name))
    .map(([, draft]) => ({
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name,
      arguments: draft.arguments || '{}',
    }));
}

function accumulateOpenAiChunk(acc: SseAccumulator, data: Record<string, unknown>): void {
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const choice = asRecord(choices[0]);
  if (!choice) {
    const usage = extractUsage(data.usage);
    if (usage) acc.usage = mergeUsage(acc.usage, usage);
    if (typeof data.model === 'string' && data.model) acc.model = data.model;
    return;
  }
  const delta = asRecord(choice.delta) ?? asRecord(choice.message);
  if (delta) {
    if (typeof delta.content === 'string') acc.text += delta.content;
    else if (Array.isArray(delta.content)) acc.text += textOfContent(delta.content);
    if (typeof delta.reasoning_content === 'string') acc.reasoningText += delta.reasoning_content;
    else if (typeof delta.reasoning === 'string') acc.reasoningText += delta.reasoning;
    if (Array.isArray(delta.tool_calls)) {
      delta.tool_calls.forEach((rawCall, fallbackIndex) => {
        const record = asRecord(rawCall);
        const index = record && Number.isInteger(record.index) ? Number(record.index) : fallbackIndex;
        addToolDelta(acc, index, rawCall);
      });
    }
  }
  if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
    acc.finishReason = choice.finish_reason;
    acc.sawDone = true;
    if (isTruncatedFinish(choice.finish_reason)) acc.truncated = true;
  }
  const usage = extractUsage(data.usage);
  if (usage) acc.usage = mergeUsage(acc.usage, usage);
  if (typeof data.model === 'string' && data.model) acc.model = data.model;
}

function accumulateClaudeEvent(acc: SseAccumulator, data: Record<string, unknown>): void {
  const type = data.type;
  if (type === 'message_start') {
    const message = asRecord(data.message);
    if (message) {
      if (typeof message.model === 'string') acc.model = message.model;
      const usage = extractUsage(message.usage);
      if (usage) acc.usage = mergeUsage(acc.usage, usage);
      if (Array.isArray(message.content)) {
        for (const rawBlock of message.content) {
          const block = asRecord(rawBlock);
          if (block?.type === 'text' && typeof block.text === 'string') acc.text += block.text;
        }
      }
    }
    return;
  }
  if (type === 'content_block_start') {
    const block = asRecord(data.content_block);
    const index = Number.isInteger(data.index) ? Number(data.index) : acc.tools.size;
    if (block?.type === 'tool_use' && typeof block.name === 'string') {
      acc.tools.set(index, {
        ...(typeof block.id === 'string' ? { id: block.id } : {}),
        name: block.name,
        arguments: '',
      });
    } else if (block?.type === 'text' && typeof block.text === 'string') {
      acc.text += block.text;
    }
    return;
  }
  if (type === 'content_block_delta') {
    const delta = asRecord(data.delta);
    if (!delta) return;
    if (delta.type === 'text_delta' && typeof delta.text === 'string') acc.text += delta.text;
    else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') acc.reasoningText += delta.thinking;
    else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
      const index = Number.isInteger(data.index) ? Number(data.index) : 0;
      const draft = acc.tools.get(index);
      if (draft) draft.arguments += delta.partial_json;
    }
    return;
  }
  if (type === 'message_delta') {
    const delta = asRecord(data.delta);
    if (typeof delta?.stop_reason === 'string' && delta.stop_reason) {
      acc.finishReason = delta.stop_reason;
      if (isTruncatedFinish(delta.stop_reason)) acc.truncated = true;
    }
    const usage = extractUsage(data.usage);
    if (usage) acc.usage = mergeUsage(acc.usage, usage);
    return;
  }
  if (type === 'message_stop') acc.sawDone = true;
}

function accumulateGeminiChunk(acc: SseAccumulator, data: Record<string, unknown>): void {
  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  const candidate = asRecord(candidates[0]);
  if (candidate) {
    const content = asRecord(candidate.content);
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const rawPart of parts) {
      const part = asRecord(rawPart);
      if (!part) continue;
      if (typeof part.text === 'string') {
        if (part.thought === true) acc.reasoningText += part.text;
        else acc.text += part.text;
      } else if (asRecord(part.functionCall)) {
        const call = asRecord(part.functionCall) ?? {};
        if (typeof call.name === 'string') {
          const index = acc.tools.size;
          acc.tools.set(index, {
            ...(typeof call.id === 'string' ? { id: call.id } : {}),
            name: call.name,
            arguments: JSON.stringify(call.args ?? {}),
          });
        }
      }
    }
    if (typeof candidate.finishReason === 'string' && candidate.finishReason) {
      acc.finishReason = candidate.finishReason;
      acc.sawDone = true;
      if (isTruncatedFinish(candidate.finishReason)) acc.truncated = true;
    }
  }
  const blockReason = asRecord(data.promptFeedback)?.blockReason;
  if (typeof blockReason === 'string' && blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
    acc.finishReason = blockReason;
    acc.sawDone = true;
    acc.truncated = true;
  }
  const usage = extractUsage(data.usageMetadata);
  if (usage) acc.usage = mergeUsage(acc.usage, usage);
  if (typeof data.modelVersion === 'string' && data.modelVersion) acc.model = data.modelVersion;
}

function accumulateResponsesEvent(acc: SseAccumulator, data: Record<string, unknown>): void {
  const type = data.type;
  if (type === 'response.output_text.delta' && typeof data.delta === 'string') {
    acc.text += data.delta;
  } else if (
    (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta')
    && typeof data.delta === 'string'
  ) {
    acc.reasoningText += data.delta;
  } else if (type === 'response.output_item.done') {
    const item = asRecord(data.item);
    if (item?.type === 'function_call' && typeof item.name === 'string') {
      acc.tools.set(acc.tools.size, {
        ...(typeof item.call_id === 'string' ? { id: item.call_id } : typeof item.id === 'string' ? { id: item.id } : {}),
        name: item.name,
        arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
      });
    }
  } else if (type === 'response.completed' || type === 'response.incomplete') {
    const response = asRecord(data.response);
    acc.sawDone = true;
    if (response) {
      const usage = extractUsage(response.usage);
      if (usage) acc.usage = mergeUsage(acc.usage, usage);
      if (typeof response.model === 'string' && response.model) acc.model = response.model;
      if (typeof response.output_text === 'string' && !acc.text) acc.text = response.output_text;
      const details = asRecord(response.incomplete_details);
      if (type === 'response.incomplete' || response.status === 'incomplete') {
        acc.truncated = true;
        acc.finishReason = typeof details?.reason === 'string' ? details.reason : 'incomplete';
      } else if (typeof response.status === 'string') {
        acc.finishReason = response.status;
      }
    } else if (type === 'response.incomplete') {
      acc.truncated = true;
    }
  }
}

function accumulateInteractionsEvent(acc: SseAccumulator, data: Record<string, unknown>): void {
  const eventType = data.event_type;
  if (eventType === 'step.start') {
    const step = asRecord(data.step);
    if (step?.type === 'model_output' && Array.isArray(step.content)) {
      for (const rawBlock of step.content) {
        const block = asRecord(rawBlock);
        if (block?.type === 'text' && typeof block.text === 'string') acc.text += block.text;
      }
    }
  } else if (eventType === 'step.delta') {
    const delta = asRecord(data.delta);
    if (delta?.type === 'text' && typeof delta.text === 'string') acc.text += delta.text;
  } else if (eventType === 'interaction.completed' || eventType === 'interaction.incomplete') {
    const interaction = asRecord(data.interaction);
    acc.sawDone = true;
    if (eventType === 'interaction.incomplete') {
      acc.truncated = true;
      acc.finishReason = 'incomplete';
    } else if (interaction && typeof interaction.status === 'string') {
      acc.finishReason = interaction.status;
    }
    const usage = extractUsage(interaction?.usage ?? data.usage);
    if (usage) acc.usage = mergeUsage(acc.usage, usage);
    if (interaction && typeof interaction.model === 'string' && interaction.model) acc.model = interaction.model;
  }
}

function parseSseCompletion(
  rawText: string,
  protocol: DirectApiProtocol,
  endpoint: string,
  httpStatus: number,
): ParsedCompletion & { sawDone: boolean } {
  const acc: SseAccumulator = {
    text: '',
    reasoningText: '',
    tools: new Map(),
    truncated: false,
    sawDone: false,
  };
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload) continue;
    if (payload === '[DONE]') {
      acc.sawDone = true;
      continue;
    }
    let data: unknown;
    try {
      data = JSON.parse(payload);
    } catch {
      continue;
    }
    if (extractProviderError(data)) throwProviderError(data, endpoint, httpStatus, rawText);
    const record = asRecord(data);
    if (!record) continue;
    accumulateOpenAiChunk(acc, record);
    if (protocol === 'claude_messages') accumulateClaudeEvent(acc, record);
    else if (protocol === 'gemini_generate_content') accumulateGeminiChunk(acc, record);
    else if (protocol === 'openai_responses') accumulateResponsesEvent(acc, record);
    else if (protocol === 'gemini_interactions') accumulateInteractionsEvent(acc, record);
  }
  return {
    text: acc.text,
    reasoningText: acc.reasoningText,
    toolCalls: finishToolDrafts(acc.tools),
    finishReason: acc.finishReason,
    truncated: acc.truncated,
    usage: acc.usage,
    model: acc.model,
    sawDone: acc.sawDone,
  };
}

// ── Direct completion ─────────────────────────────────────────────────────

export async function sendDirectCompletion(
  endpoint: string,
  payload: Record<string, unknown>,
  headers: HeadersInit = {},
  signal?: AbortSignal | null,
): Promise<AiCompletionTransportResult> {
  throwIfAborted(signal);
  const startedAt = Date.now();
  const protocol = detectDirectProtocol(endpoint);
  const requestBody = buildRequestBody(protocol, payload);
  const url = resolveDirectEndpoint(endpoint, protocol, payload);
  const stream = requestBody.stream === true || payload.stream === true;

  const finalHeaders = new Headers(headers ?? {});
  if (!finalHeaders.has('content-type')) finalHeaders.set('Content-Type', 'application/json');
  if (protocol === 'claude_messages') {
    if (!finalHeaders.has('anthropic-version')) finalHeaders.set('anthropic-version', '2023-06-01');
    if (!finalHeaders.has('anthropic-dangerous-direct-browser-access')) {
      finalHeaders.set('anthropic-dangerous-direct-browser-access', 'true');
    }
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: finalHeaders,
      body: JSON.stringify(requestBody),
      signal: signal ?? undefined,
    });
  } catch (error) {
    if (signal?.aborted) throw getAbortReason(signal);
    if (isAbortError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error ?? '未知错误');
    throw new AiGatewayError({ kind: 'network', message: `API 请求网络失败：${reason}`, endpoint: url });
  }
  if (!response.ok) await throwHttpError(response, url, signal);

  let rawText: string;
  try {
    rawText = await readResponseText(response, signal);
  } catch (error) {
    if (signal?.aborted) throw getAbortReason(signal);
    if (isAbortError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error ?? '未知错误');
    throw new AiGatewayError({
      kind: 'network',
      message: `API 响应读取失败：${reason}`,
      endpoint: url,
      httpStatus: response.status,
    });
  }

  const httpStatus = response.status;
  const durationMs = Date.now() - startedAt;
  const eventStream = stream || /text\/event-stream/i.test(response.headers?.get?.('content-type') ?? '');

  if (eventStream) {
    if (rawText.trimStart().startsWith('{')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
      if (parsed !== null) {
        if (extractProviderError(parsed)) throwProviderError(parsed, url, httpStatus, rawText);
        const normalized = normalizeCompletionPayload(parsed, protocol);
        if (normalized.truncated) throwIncomplete(normalized.finishReason, url, httpStatus, rawText);
        if (!normalized.text && !normalized.toolCalls.length) {
          throw new AiGatewayError({
            kind: 'empty_response',
            httpStatus,
            message: '模型响应内容为空。',
            endpoint: url,
            bodyText: sanitizeForDisplay(rawText),
          });
        }
        return {
          ...normalized,
          rawText,
          httpStatus,
          streamed: false,
          durationMs,
        };
      }
    }
    const parsed = parseSseCompletion(rawText, protocol, url, httpStatus);
    if (!parsed.sawDone) {
      throw new AiGatewayError({
        kind: 'incomplete',
        httpStatus,
        message: '流式响应未收到结束标记（可能被网络中断或截断）。',
        endpoint: url,
        bodyText: sanitizeForDisplay(rawText),
      });
    }
    if (parsed.truncated) throwIncomplete(parsed.finishReason, url, httpStatus, rawText);
    if (!parsed.text && !parsed.toolCalls.length) {
      throw new AiGatewayError({
        kind: 'empty_response',
        httpStatus,
        message: '模型响应内容为空。',
        endpoint: url,
        bodyText: sanitizeForDisplay(rawText),
      });
    }
    return {
      text: parsed.text,
      reasoningText: parsed.reasoningText,
      toolCalls: parsed.toolCalls,
      finishReason: parsed.finishReason,
      truncated: false,
      usage: parsed.usage,
      model: parsed.model,
      rawText,
      httpStatus,
      streamed: true,
      durationMs,
    };
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(rawText);
  } catch {
    throw new AiGatewayError({
      kind: 'invalid_response',
      httpStatus,
      message: '响应不是合法 JSON。',
      endpoint: url,
      bodyText: sanitizeForDisplay(rawText),
    });
  }
  if (extractProviderError(parsedPayload)) throwProviderError(parsedPayload, url, httpStatus, rawText);
  const normalized = normalizeCompletionPayload(parsedPayload, protocol);
  if (normalized.truncated) throwIncomplete(normalized.finishReason, url, httpStatus, rawText);
  if (!normalized.text && !normalized.toolCalls.length) {
    throw new AiGatewayError({
      kind: 'empty_response',
      httpStatus,
      message: '模型响应内容为空。',
      endpoint: url,
      bodyText: sanitizeForDisplay(rawText),
    });
  }
  return {
    ...normalized,
    rawText,
    httpStatus,
    streamed: false,
    durationMs,
  };
}

// ── Host (Tavern) completion ──────────────────────────────────────────────

interface HostContextLike {
  getRequestHeaders?: () => Record<string, string>;
  generateQuietPrompt?: (...args: unknown[]) => Promise<string> | string;
  generateRaw?: (options: Record<string, unknown>) => Promise<string> | string;
  TavernHelper?: {
    generateRaw?: (options: Record<string, unknown>) => Promise<string> | string;
    stopGenerationById?: (generationId: string) => unknown;
  };
  [key: string]: unknown;
}

interface TavernHelperLike {
  generateRaw?: (options: Record<string, unknown>) => Promise<string> | string;
  stopGenerationById?: (generationId: string) => unknown;
}

function getHostContext(): HostContextLike | undefined {
  try {
    const host = (globalThis as { SillyTavern?: { getContext?: () => unknown } }).SillyTavern;
    const context = host && typeof host.getContext === 'function' ? host.getContext() : undefined;
    return context && typeof context === 'object' ? (context as HostContextLike) : undefined;
  } catch {
    return undefined;
  }
}

export function getHostRequestHeaders(): Record<string, string> {
  try {
    const api = (globalThis as {
      SillyTavern_API_ACU?: { getRequestHeaders?: () => Record<string, string> };
    }).SillyTavern_API_ACU;
    if (api && typeof api.getRequestHeaders === 'function') {
      const headers = api.getRequestHeaders();
      if (headers && typeof headers === 'object') return { ...headers };
    }
    const context = getHostContext();
    if (context && typeof context.getRequestHeaders === 'function') {
      const headers = context.getRequestHeaders();
      if (headers && typeof headers === 'object') return { ...headers };
    }
  } catch {
    // Missing host header provider degrades to an empty header set.
  }
  return {};
}

function resolveTavernHelper(): TavernHelperLike | null {
  const fromGlobal = (globalThis as { TavernHelper?: unknown }).TavernHelper;
  if (fromGlobal && typeof fromGlobal === 'object') return fromGlobal as TavernHelperLike;
  const context = getHostContext();
  if (context?.TavernHelper && typeof context.TavernHelper === 'object') return context.TavernHelper;
  return null;
}

function normalizeTavernRole(role: unknown): 'system' | 'user' | 'assistant' {
  const lowered = String(role ?? '').toLowerCase();
  if (lowered === 'system' || lowered === 'developer') return 'system';
  if (lowered === 'assistant') return 'assistant';
  return 'user';
}

function buildTavernGenerateConfig(
  messages: readonly ChatCompletionMessage[],
  options: TavernCompletionOptions,
): Record<string, unknown> {
  const config: Record<string, unknown> = { ...options };
  delete config.generationId;
  delete config.shouldStream;
  delete config.shouldSilence;
  delete config.orderedPrompts;
  if (options.generationId !== undefined && config.generation_id === undefined) {
    config.generation_id = options.generationId;
  }
  if (options.shouldStream !== undefined && config.should_stream === undefined) {
    config.should_stream = options.shouldStream === true;
  }
  if (options.shouldSilence !== undefined && config.should_silence === undefined) {
    config.should_silence = options.shouldSilence === true;
  }
  if (config.ordered_prompts === undefined) {
    config.ordered_prompts = messages.map((message) => ({
      role: normalizeTavernRole(message.role),
      content: String(message.content ?? ''),
    }));
  }
  return config;
}

function buildQuietPromptText(messages: readonly ChatCompletionMessage[]): string {
  const nonEmpty = messages.filter((message) => String(message.content ?? '').length > 0);
  if (nonEmpty.length === 1) return String(nonEmpty[0].content);
  return nonEmpty.map((message) => `${normalizeTavernRole(message.role)}:\n${String(message.content)}`).join('\n\n');
}

function buildTavernResult(raw: unknown, streamed: boolean, startedAt: number): AiCompletionTransportResult {
  const text = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  if (!text.trim()) {
    throw new AiGatewayError({ kind: 'empty_response', message: '酒馆转接返回内容为空。' });
  }
  return {
    text,
    reasoningText: '',
    toolCalls: [],
    truncated: false,
    rawText: text,
    streamed,
    durationMs: Date.now() - startedAt,
  };
}

export async function sendTavernCompletion(
  messages: readonly ChatCompletionMessage[],
  options: TavernCompletionOptions = {},
  signal?: AbortSignal | null,
): Promise<AiCompletionTransportResult> {
  throwIfAborted(signal);
  const startedAt = Date.now();
  const helper = resolveTavernHelper();
  const context = getHostContext();
  const generateRaw = typeof helper?.generateRaw === 'function'
    ? helper.generateRaw
    : typeof context?.generateRaw === 'function'
      ? context.generateRaw
      : undefined;

  if (generateRaw) {
    const config = buildTavernGenerateConfig(messages, options);
    const generationId = typeof config.generation_id === 'string' ? config.generation_id : '';
    try {
      const pending = Promise.resolve().then(() => (
        helper?.generateRaw ? generateRaw.call(helper, config) : generateRaw.call(context, config)
      ));
      const result = await raceWithAbort(pending, signal, () => {
        if (!generationId) return;
        const stop = helper?.stopGenerationById
          ?? context?.TavernHelper?.stopGenerationById
          ?? (context as { stopGenerationById?: (id: string) => unknown } | undefined)?.stopGenerationById;
        if (typeof stop === 'function') {
          try {
            stop.call(helper ?? context, generationId);
          } catch {
            // Best-effort stop; abort rejection still wins.
          }
        }
      });
      const streamed = options.shouldStream === true || options.should_stream === true;
      return buildTavernResult(result, streamed, startedAt);
    } catch (error) {
      if (signal?.aborted) throw getAbortReason(signal);
      if (isAbortError(error)) throw error;
      if (error instanceof AiGatewayError) throw error;
      const reason = error instanceof Error ? error.message : String(error ?? '未知错误');
      throw new AiGatewayError({ kind: 'provider', message: `酒馆转接发送失败：${reason}` });
    }
  }

  const generateQuietPrompt = typeof context?.generateQuietPrompt === 'function'
    ? context.generateQuietPrompt
    : undefined;
  if (generateQuietPrompt) {
    const promptText = buildQuietPromptText(messages);
    const quietToLoud = options.quietToLoud === true || options.shouldLoud === true;
    const skipWian = options.skipWian === true;
    const args: unknown[] = [promptText, quietToLoud, skipWian];
    if (
      options.quietImage !== undefined
      || options.quietName !== undefined
      || options.responseLength !== undefined
      || options.forceChid !== undefined
    ) {
      args.push(options.quietImage, options.quietName, options.responseLength, options.forceChid);
    }
    try {
      const pending = Promise.resolve().then(() => generateQuietPrompt.apply(context, args));
      const result = await raceWithAbort(pending, signal);
      return buildTavernResult(result, false, startedAt);
    } catch (error) {
      if (signal?.aborted) throw getAbortReason(signal);
      if (isAbortError(error)) throw error;
      if (error instanceof AiGatewayError) throw error;
      const reason = error instanceof Error ? error.message : String(error ?? '未知错误');
      throw new AiGatewayError({ kind: 'provider', message: `酒馆转接发送失败：${reason}` });
    }
  }

  throw new AiGatewayError({
    kind: 'host_unavailable',
    message: '酒馆转接发送不可用：宿主未提供 generateRaw 或 generateQuietPrompt。',
  });
}

// ── Model list ────────────────────────────────────────────────────────────

export function resolveModelsEndpoint(endpoint: string): string {
  const raw = String(endpoint ?? '').trim();
  if (!raw) return '';
  const withoutHash = raw.split('#')[0] ?? raw;
  const queryIndex = withoutHash.indexOf('?');
  const rawPath = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const query = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '';
  const base = rawPath.replace(/\/+$/, '');
  if (/\/models$/i.test(base)) return raw;
  const geminiMatch = base.match(/^(.*\/models)\/[^/]+:(?:stream)?generateContent$/i);
  if (geminiMatch) {
    const keptQuery = query.split('&').filter((part) => part && !/^alt=sse$/i.test(part)).join('&');
    return keptQuery ? `${geminiMatch[1]}?${keptQuery}` : geminiMatch[1];
  }
  const cleanedBase = base.replace(
    /\/(?:chat\/completions|responses|messages|interactions|embeddings|api\/embeddings|api\/embed|api\/tags|rerank|api\/rerank)$/i,
    '',
  );
  let modelsPath: string;
  if (/\/v1(?:beta)?$/i.test(cleanedBase)) {
    modelsPath = `${cleanedBase}/models`;
  } else {
    let isGoogleRoot = false;
    try {
      const parsed = new URL(cleanedBase);
      isGoogleRoot = parsed.hostname === 'generativelanguage.googleapis.com'
        && !/\/v1(?:beta)?(?:\/|$)/i.test(parsed.pathname);
    } catch {
      // Relative endpoints keep the plain suffix.
    }
    modelsPath = isGoogleRoot ? `${cleanedBase}/v1beta/models` : `${cleanedBase}/models`;
  }
  return query ? `${modelsPath}?${query}` : modelsPath;
}

function extractModelIds(payload: unknown): string[] {
  const ids: string[] = [];
  const push = (value: unknown): void => {
    let id = '';
    if (typeof value === 'string') id = value;
    else {
      const record = asRecord(value);
      if (record) {
        id = typeof record.id === 'string'
          ? record.id
          : typeof record.name === 'string'
            ? record.name
            : typeof record.model === 'string' ? record.model : '';
      }
    }
    id = id.trim().replace(/^models\//, '');
    if (id) ids.push(id);
  };
  if (Array.isArray(payload)) {
    payload.forEach(push);
  } else if (asRecord(payload)) {
    const record = payload as Record<string, unknown>;
    const data = record.data;
    const dataRecord = asRecord(data);
    const list = Array.isArray(data)
      ? data
      : Array.isArray(record.models)
        ? record.models
        : Array.isArray(record.embeddings) ? [] : Array.isArray(dataRecord?.models) ? dataRecord.models : [];
    list.forEach(push);
  }
  return [...new Set(ids)];
}

function buildModelListHttpError(status: number, rawText: string): string {
  const parsed = parseHttpErrorPayload(rawText);
  const detail = sanitizeForDisplay(parsed.message || rawText || '未知错误');
  let message = `API端点状态检查失败: ${status} ${detail}`;
  if (status === 401) {
    message += ' 请检查 API Key 是否正确、完整且未过期（401 unauthorized：API Key 无效）。';
  } else if (status === 404) {
    message += ' 请检查接口地址是否完整、模型名是否存在（404 not found：模型不存在或地址错误，可点「拉取模型列表」重选）。';
  }
  return message;
}

export async function fetchAvailableModels(
  endpoint: string,
  headers: HeadersInit = {},
  signal?: AbortSignal | null,
): Promise<FetchModelsResult> {
  const rawEndpoint = String(endpoint ?? '').trim();
  if (!rawEndpoint) return { success: false, error: '请输入API基础URL。' };
  if (signal?.aborted) return { success: false, error: '模型列表请求已取消。' };
  const url = resolveModelsEndpoint(rawEndpoint);
  const requestHeaders = new Headers(headers ?? {});
  if (!requestHeaders.has('accept')) requestHeaders.set('Accept', 'application/json');

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      headers: requestHeaders,
      signal: signal ?? undefined,
    });
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      return { success: false, error: '模型列表请求已取消。' };
    }
    const reason = error instanceof Error ? error.message : String(error ?? '未知错误');
    return { success: false, error: `API 请求网络失败：${reason}` };
  }

  let rawText: string;
  try {
    rawText = await readResponseText(response, signal);
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      return { success: false, error: '模型列表请求已取消。' };
    }
    const reason = error instanceof Error ? error.message : String(error ?? '未知错误');
    return { success: false, error: `读取模型列表响应失败：${reason}` };
  }
  if (!response.ok) return { success: false, error: buildModelListHttpError(response.status, rawText) };

  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    return { success: false, error: '模型列表响应不是合法 JSON。' };
  }
  if (asRecord(payload)?.cancelled === true) {
    return {
      success: false,
      error: '已取消连接自定义端点。请在 TauriTavern 弹出的「允许连接到自定义端点？」授权窗中点击「信任并连接」后重试。',
    };
  }
  const providerError = extractProviderError(payload);
  if (providerError) {
    return { success: false, error: `API请求失败: ${sanitizeForDisplay(providerError.message)}` };
  }
  const models = extractModelIds(payload);
  if (!models.length) return { success: false, error: '未能解析模型数据或列表为空。' };
  return { success: true, models };
}
