/**
 * domain/recall/recall-settings.ts — Chronicle recall configuration defaults,
 * normalization (supporting both vnext and legacy field names), and pure predicates.
 *
 * Pure functions and constants only. Zero global mutable state, zero legacy imports.
 */

import type { ApiPresetConfig } from '../contracts';
import type {
  ChronicleRecallSettings,
  RecallEngineType,
  RecallMode,
  RecallProvider,
} from '../m4-contracts';
import {
  AIHUBMIX_DECISION_URL,
  DEFAULT_AIHUBMIX_DECISION_MODEL,
  DEFAULT_OPENROUTER_DECISION_MODEL,
  DEFAULT_SILICONFLOW_DECISION_MODEL,
  OPENROUTER_DECISION_URL,
  SILICONFLOW_DECISION_URL,
  sanitizeDecisionApiKey,
  validateDecisionEndpointUrl,
  type DecisionApiProvider,
} from './decision-api-client';

export type ExtendedRecallProvider = RecallProvider;
export type RecallScoringContent = 'summary' | 'full';

/** Worldbook source for recall scoring. `'active'` = whatever the main text receives (legacy default). */
export type RecallWorldbookSource = 'chat' | 'character' | 'manual' | 'active';

export interface RecallWorldbookConfigRaw {
  readonly source?: RecallWorldbookSource;
  readonly manualSelection?: readonly string[];
  readonly enabledEntries?: Readonly<Record<string, readonly (number | string)[]>>;
}

export interface RecallSettingsExtras {
  readonly providerRaw?: ExtendedRecallProvider;
  readonly endpoint?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly scoringContent?: RecallScoringContent;
  readonly customUrl?: string;
  readonly customApiUrl?: string;
  readonly customApiKey?: string;
  readonly customModel?: string;
  readonly siliconflowApiKey?: string;
  readonly siliconflowModel?: string;
  readonly openrouterApiKey?: string;
  readonly openrouterModel?: string;
  readonly aihubmixApiKey?: string;
  readonly aihubmixModel?: string;
  readonly decisionRecallWorldbookConfig?: RecallWorldbookConfigRaw;
  /** Active plot/time-recall preset `contextExcludeRules` (raw shape preserved; parsed at floor-cleaning time). */
  readonly contextExcludeRules?: unknown;
  readonly contextExcludeTags?: string;
}

export type ExtendedChronicleRecallSettings = ChronicleRecallSettings & RecallSettingsExtras;

export const DEFAULT_LOCAL_FIXED_COUNT = 5;
export const DEFAULT_MODEL_FIXED_COUNT = 5;
export const DEFAULT_MAX_RECALL_COUNT = 20;
export const DEFAULT_CONTEXT_AI_FLOORS = 2;
export const DEFAULT_RECALL_BATCH_SIZE = 20;
export const DEFAULT_RECALL_CONCURRENCY = 3;
export const DEFAULT_RECALL_JUDGE_RUNS = 1;
export const DEFAULT_RECALL_MAX_RETRIES = 2;
export const DEFAULT_RECALL_SCORING_CONTENT: RecallScoringContent = 'full';

export const MIN_LOCAL_FIXED_COUNT = 0;
export const MAX_LOCAL_FIXED_COUNT = 5;
export const MIN_MAX_RECALL_COUNT = 1;
/** Unified with the settings UI / master defaults: max total 50 minus the 5 fixed rows. */
export const MAX_MAX_RECALL_COUNT = 45;
export const MIN_CONTEXT_AI_FLOORS = 0;
export const MAX_CONTEXT_AI_FLOORS = 10;
export const MIN_RECALL_BATCH_SIZE = 1;
export const MAX_RECALL_BATCH_SIZE = 50;
export const MIN_RECALL_CONCURRENCY = 1;
export const MAX_RECALL_CONCURRENCY = 100;
export const MIN_RECALL_JUDGE_RUNS = 1;
export const MAX_RECALL_JUDGE_RUNS = 10;
export const MIN_RECALL_MAX_RETRIES = 0;
export const MAX_RECALL_MAX_RETRIES = 5;

/**
 * Single source of truth for the default standalone-recall directive.
 * (ui-bridge facades must mirror this exact text — legacy wording.)
 */
export const DEFAULT_RECALL_DIRECTIVE = [
  '以下是用户的本轮输入：',
  '<本轮用户输入>',
  '$8',
  '</本轮用户输入>',
  '',
  '以下编码是与本轮剧情相关的既定事实记忆的索引编码，按时间先后排列。请参考这些过去的记忆保持剧情连续性，不要在正文里直接引用编码：',
  '{{recall}}',
].join('\n');

export const DEFAULT_DECISION_RECALL_DIRECTIVE = DEFAULT_RECALL_DIRECTIVE;

const VALID_PROVIDERS: ReadonlySet<RecallProvider> = new Set<RecallProvider>([
  'custom',
  'openrouter',
  'siliconflow',
  'aihubmix',
  'default_preset',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isProvided(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function readBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (!isProvided(value)) return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

function normalizeEngine(raw: unknown): RecallEngineType {
  return raw === 'local' ? 'local' : 'model';
}

function normalizeMode(raw: unknown): RecallMode {
  if (raw === 'plot_replace' || raw === 'plot_task') {
    return 'plot_replace';
  }
  return 'standalone';
}

function normalizeProvider(raw: unknown): RecallProvider {
  if (typeof raw === 'string' && VALID_PROVIDERS.has(raw as RecallProvider)) {
    return raw as RecallProvider;
  }
  return 'custom';
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeRecallWorldbookConfig(raw: unknown): RecallWorldbookConfigRaw | undefined {
  if (!isRecord(raw)) return undefined;
  const sourceRaw = readNonEmptyString(raw['source']);
  // Legacy default is 'active' （正文接收）; never silently coerce it to 'character'.
  const source: RecallWorldbookSource =
    sourceRaw === 'manual' || sourceRaw === 'chat' || sourceRaw === 'character' || sourceRaw === 'active'
      ? sourceRaw
      : 'active';
  const manualSelection = Array.isArray(raw['manualSelection'])
    ? raw['manualSelection'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  const enabledEntriesRaw = raw['enabledEntries'];
  let enabledEntries: Record<string, readonly (number | string)[]> | undefined;
  if (isRecord(enabledEntriesRaw)) {
    const out: Record<string, readonly (number | string)[]> = {};
    for (const [bookName, uids] of Object.entries(enabledEntriesRaw)) {
      if (Array.isArray(uids)) {
        out[bookName] = uids.filter(
          (u): u is number | string => typeof u === 'number' || typeof u === 'string',
        );
      }
    }
    enabledEntries = out;
  }
  return {
    source,
    ...(manualSelection !== undefined ? { manualSelection } : {}),
    ...(enabledEntries !== undefined ? { enabledEntries } : {}),
  };
}

/** Legacy fallback scope keys (`d681465c` character-scope): chat filename is tried before these. */
export const RECALL_CHARACTER_DEFAULT_KEYS: readonly string[] = ['default', '__default__'];

/**
 * Candidate `characterSettings` keys for a character key, bridging legacy
 * `char:` keys and the bare-avatar keys written by current UI. Group keys
 * (`group:<id>`) and the `default`/`__default__` fallbacks stay exactly as-is
 * so group chats never collapse onto a single character's config.
 */
export function recallCharacterKeyCandidates(characterKey: string | null | undefined): string[] {
  const key = String(characterKey ?? '').trim();
  if (!key) return [];
  const candidates: string[] = [key];
  if (key === 'default' || key === '__default__') {
    return candidates;
  }
  if (key.startsWith('char:')) {
    const bare = key.slice('char:'.length).trim();
    if (bare && !candidates.includes(bare)) candidates.push(bare);
  } else if (!key.startsWith('group:') && !key.startsWith('charname:')) {
    const legacy = `char:${key}`;
    if (!candidates.includes(legacy)) candidates.push(legacy);
  }
  return candidates;
}

function withRecallDefaultFallbacks(candidates: readonly string[]): string[] {
  const out: string[] = [];
  for (const candidate of [...candidates, ...RECALL_CHARACTER_DEFAULT_KEYS]) {
    if (candidate && !out.includes(candidate)) out.push(candidate);
  }
  return out;
}

/**
 * Reads the character-scoped recall worldbook config saved at
 * `sections.characterSettings[key].decisionRecallWorldbookConfig` (via the
 * decision-recall page / form-fill entries), bridging legacy key formats.
 * Returns undefined when nothing was saved for this character.
 */
export function extractCharacterRecallWorldbookConfig(
  sections: unknown,
  characterKey?: string | null,
): RecallWorldbookConfigRaw | undefined {
  if (!isRecord(sections)) return undefined;
  const charSettings = sections['characterSettings'];
  if (!isRecord(charSettings)) return undefined;
  // Legacy order: reliable card/group key first, then the chat-filename key
  // itself when the caller resolved to it, finally 'default' / '__default__'.
  const candidates = withRecallDefaultFallbacks(recallCharacterKeyCandidates(characterKey));
  for (const candidate of candidates) {
    const entry = charSettings[candidate];
    if (!isRecord(entry)) continue;
    const normalized = normalizeRecallWorldbookConfig(entry['decisionRecallWorldbookConfig']);
    if (normalized) return normalized;
  }
  return undefined;
}

/** Character shape that may carry a group-chat identity (legacy `group:<id>` scope). */
export interface RecallCharacterLike {
  readonly name?: string;
  readonly groupId?: string | number | null;
  readonly group_id?: string | number | null;
}

/** Minimal host shape needed to resolve the current character's recall-config identity. */
export interface RecallCharacterHostLike {
  readonly getCharacterAvatar?: () => string | null;
  readonly getCharacterId: () => string | null;
  readonly getCurrentCharacter?: () => RecallCharacterLike | null;
  /** Group-chat id when the host is in a group chat (legacy scope priority 1). */
  readonly getGroupId?: () => string | number | null;
  readonly getCurrentGroupId?: () => string | number | null;
  readonly groupId?: string | number | null;
  /** Current chat filename/id — the legacy per-chat fallback scope key. */
  readonly getChatId?: () => string | null;
  readonly getCurrentChatId?: () => string | null;
  readonly getChatFileIdentifier?: () => string | null;
  readonly chatId?: string | null;
}

export interface RecallCharacterIdentity {
  /** Canonical write key (bare avatar when available, matching current UI). */
  readonly canonicalKey: string;
  /** Every key under which this character's config may have been stored. */
  readonly candidateKeys: readonly string[];
}

/**
 * Resolves the current character's recall-config identity from host state.
 * Write key stays the bare avatar (current UI convention); reads additionally
 * honour the legacy `char:<avatar>`, `charname:<name>`, and bare-id formats
 * via {@link recallCharacterKeyCandidates}, so pre-rewrite per-character
 * configs are not orphaned. Mirrors the ui-bridge identity resolution without
 * importing from `ui-bridge` (app → domain layering stays clean).
 */
function readRecallHostString(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  return text === '' || text.toLowerCase() === 'null' || text.toLowerCase() === 'undefined' ? '' : text;
}

function resolveRecallGroupId(host: RecallCharacterHostLike): string {
  const fromGetter = typeof host.getGroupId === 'function'
    ? readRecallHostString(host.getGroupId())
    : typeof host.getCurrentGroupId === 'function'
      ? readRecallHostString(host.getCurrentGroupId())
      : readRecallHostString(host.groupId);
  if (fromGetter) return fromGetter.replace(/^group:/i, '').trim();
  const character = typeof host.getCurrentCharacter === 'function' ? host.getCurrentCharacter() : null;
  return readRecallHostString(character?.groupId ?? character?.group_id).replace(/^group:/i, '').trim();
}

function resolveRecallChatKey(host: RecallCharacterHostLike): string {
  if (typeof host.getChatId === 'function') {
    const chatId = readRecallHostString(host.getChatId());
    if (chatId) return chatId;
  }
  if (typeof host.getCurrentChatId === 'function') {
    const chatId = readRecallHostString(host.getCurrentChatId());
    if (chatId) return chatId;
  }
  if (typeof host.getChatFileIdentifier === 'function') {
    const chatId = readRecallHostString(host.getChatFileIdentifier());
    if (chatId) return chatId;
  }
  return readRecallHostString(host.chatId);
}

export function resolveRecallCharacterIdentity(host: RecallCharacterHostLike): RecallCharacterIdentity {
  const avatar = typeof host.getCharacterAvatar === 'function'
    ? String(host.getCharacterAvatar() ?? '').trim()
    : '';
  const charId = String(host.getCharacterId() ?? '').trim();
  const character = typeof host.getCurrentCharacter === 'function' ? host.getCurrentCharacter() : null;
  const characterName = readRecallHostString(character?.name);
  const groupId = resolveRecallGroupId(host);
  const groupKey = groupId ? `group:${groupId}` : '';
  const chatKey = resolveRecallChatKey(host);
  const bases: string[] = [];
  // Legacy priority (d681465c host-state-gateway): group > char avatar > charname.
  if (groupKey) bases.push(groupKey);
  if (avatar) bases.push(avatar);
  if (characterName) bases.push(`charname:${characterName}`);
  if (charId) bases.push(charId);
  const candidates: string[] = [];
  for (const base of bases) {
    for (const candidate of recallCharacterKeyCandidates(base)) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
  }
  // Chat-filename scope (legacy unreliable fallback) comes before the
  // generic defaults, matching character-scope.ts getLegacyChatScopeKey.
  if (chatKey && !candidates.includes(chatKey)) candidates.push(chatKey);
  const withFallbacks = withRecallDefaultFallbacks(candidates);
  return {
    // Group chats stay isolated under `group:<id>` when writing; single
    // chats keep the bare-avatar write key; characterless chats fall back
    // to the chat filename, then '__default__'.
    canonicalKey: groupKey || avatar || charId || chatKey || '__default__',
    candidateKeys: withFallbacks,
  };
}

/**
 * Canonical character key for the CURRENT host character, suitable for the
 * recall domain's `resolveCharacterKey` dependency: with this wired, the
 * domain's profile-section merge reads exactly the config the decision-recall
 * page saved for this character.
 */
export function resolveCurrentRecallCharacterKey(host: RecallCharacterHostLike): string {
  return resolveRecallCharacterIdentity(host).canonicalKey;
}

/**
 * Engine-facing character worldbook config reader, suitable for the recall
 * domain's `characterWorldbookConfigProvider` dependency: returns the current
 * character's persisted `decisionRecallWorldbookConfig` (any identity
 * candidate key, then `__default__`), or `undefined` when none was saved so
 * the domain falls back to the global recall-settings section.
 */
export function readCharacterRecallWorldbookConfig(
  host: RecallCharacterHostLike,
  sections: unknown,
): RecallWorldbookConfigRaw | undefined {
  if (!isRecord(sections)) return undefined;
  const charSettings = sections['characterSettings'];
  if (!isRecord(charSettings)) return undefined;
  const identity = resolveRecallCharacterIdentity(host);
  for (const candidate of identity.candidateKeys) {
    const entry = charSettings[candidate];
    if (!isRecord(entry)) continue;
    if (entry['decisionRecallWorldbookConfig'] === undefined) continue;
    const normalized = normalizeRecallWorldbookConfig(entry['decisionRecallWorldbookConfig']);
    if (normalized) return normalized;
  }
  return undefined;
}

function readApiKey(value: unknown): string | undefined {
  const raw = readNonEmptyString(value);
  if (raw === undefined) return undefined;
  const sanitized = sanitizeDecisionApiKey(raw);
  return sanitized.length > 0 ? sanitized : undefined;
}

function normalizeProviderRaw(raw: unknown): RecallProvider | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return VALID_PROVIDERS.has(trimmed as RecallProvider) ? (trimmed as RecallProvider) : undefined;
}

/**
 * Creates a fresh default `ChronicleRecallSettings` object.
 */
export function createDefaultRecallSettings(): ChronicleRecallSettings {
  return {
    enabled: false,
    engine: 'model',
    mode: 'standalone',
    replacePlotRecallTasks: false,
    localFixedCount: DEFAULT_LOCAL_FIXED_COUNT,
    maxRecallCount: DEFAULT_MAX_RECALL_COUNT,
    contextAiFloors: DEFAULT_CONTEXT_AI_FLOORS,
    provider: 'custom',
    batchSize: DEFAULT_RECALL_BATCH_SIZE,
    concurrency: DEFAULT_RECALL_CONCURRENCY,
    judgeRuns: DEFAULT_RECALL_JUDGE_RUNS,
    maxRetries: DEFAULT_RECALL_MAX_RETRIES,
    customDirective: DEFAULT_RECALL_DIRECTIVE,
    scoringContent: DEFAULT_RECALL_SCORING_CONTENT,
  };
}

/**
 * Normalizes untrusted recall settings from either vnext or legacy
 * `decisionRecallSettings` payloads, clamping all numeric fields safely.
 */
export function normalizeRecallSettings(raw: unknown): ExtendedChronicleRecallSettings {
  const source: Record<string, unknown> = isRecord(raw) ? raw : {};

  const maxRecallRaw = isProvided(source['maxRecallCount'])
    ? source['maxRecallCount']
    : source['recallCount'];

  const customDirective =
    readNonEmptyString(source['customDirective'])
    ?? readNonEmptyString(source['directive'])
    ?? DEFAULT_RECALL_DIRECTIVE;

  const presetId = readNonEmptyString(source['presetId']);
  // An explicit `providerRaw` (e.g. test-recall passing the real decision
  // provider alongside a `default_preset` chat provider) always wins.
  const providerRaw = normalizeProviderRaw(source['providerRaw']);
  const provider = providerRaw ?? normalizeProvider(source['provider']);

  const customUrl = readNonEmptyString(source['customUrl']) ?? readNonEmptyString(source['customApiUrl']);
  const customApiKey = readApiKey(source['customApiKey']);
  const customModel = readNonEmptyString(source['customModel']);
  const siliconflowApiKey = readApiKey(source['siliconflowApiKey']);
  const siliconflowModel = readNonEmptyString(source['siliconflowModel']);
  const openrouterApiKey = readApiKey(source['openrouterApiKey']);
  const openrouterModel = readNonEmptyString(source['openrouterModel']);
  const aihubmixApiKey = readApiKey(source['aihubmixApiKey']);
  const aihubmixModel = readNonEmptyString(source['aihubmixModel']);
  const endpoint = readNonEmptyString(source['endpoint']);
  const apiKey = readApiKey(source['apiKey']);
  const model = readNonEmptyString(source['model']);
  const scoringContent: RecallScoringContent =
    source['scoringContent'] === 'summary' ? 'summary' : DEFAULT_RECALL_SCORING_CONTENT;
  const decisionRecallWorldbookConfig = normalizeRecallWorldbookConfig(
    source['decisionRecallWorldbookConfig'] ?? source['worldbookConfig'],
  );
  const contextExcludeRulesRaw = source['contextExcludeRules'] ?? source['excludeRules'];
  const contextExcludeRules =
    (typeof contextExcludeRulesRaw === 'string' && contextExcludeRulesRaw.trim().length > 0)
    || Array.isArray(contextExcludeRulesRaw)
    || isRecord(contextExcludeRulesRaw)
      ? contextExcludeRulesRaw
      : undefined;
  const contextExcludeTags =
    readNonEmptyString(source['contextExcludeTags']) ?? readNonEmptyString(source['excludeTags']);

  const normalized: ExtendedChronicleRecallSettings = {
    enabled: source['enabled'] === true,
    engine: normalizeEngine(source['engine']),
    mode: normalizeMode(source['mode']),
    replacePlotRecallTasks: source['replacePlotRecallTasks'] === true,
    localFixedCount: readBoundedInt(
      source['localFixedCount'],
      DEFAULT_LOCAL_FIXED_COUNT,
      MIN_LOCAL_FIXED_COUNT,
      MAX_LOCAL_FIXED_COUNT,
    ),
    maxRecallCount: readBoundedInt(
      maxRecallRaw,
      DEFAULT_MAX_RECALL_COUNT,
      MIN_MAX_RECALL_COUNT,
      MAX_MAX_RECALL_COUNT,
    ),
    contextAiFloors: readBoundedInt(
      source['contextAiFloors'],
      DEFAULT_CONTEXT_AI_FLOORS,
      MIN_CONTEXT_AI_FLOORS,
      MAX_CONTEXT_AI_FLOORS,
    ),
    provider,
    batchSize: readBoundedInt(
      source['batchSize'],
      DEFAULT_RECALL_BATCH_SIZE,
      MIN_RECALL_BATCH_SIZE,
      MAX_RECALL_BATCH_SIZE,
    ),
    concurrency: readBoundedInt(
      source['concurrency'],
      DEFAULT_RECALL_CONCURRENCY,
      MIN_RECALL_CONCURRENCY,
      MAX_RECALL_CONCURRENCY,
    ),
    judgeRuns: readBoundedInt(
      source['judgeRuns'],
      DEFAULT_RECALL_JUDGE_RUNS,
      MIN_RECALL_JUDGE_RUNS,
      MAX_RECALL_JUDGE_RUNS,
    ),
    maxRetries: readBoundedInt(
      source['maxRetries'],
      DEFAULT_RECALL_MAX_RETRIES,
      MIN_RECALL_MAX_RETRIES,
      MAX_RECALL_MAX_RETRIES,
    ),
    customDirective,
    scoringContent,
    ...(presetId !== undefined ? { presetId } : {}),
    ...(providerRaw !== undefined ? { providerRaw } : provider === 'openrouter' ? { providerRaw: 'openrouter' } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(customUrl !== undefined ? { customUrl, customApiUrl: customUrl } : {}),
    ...(customApiKey !== undefined ? { customApiKey } : {}),
    ...(customModel !== undefined ? { customModel } : {}),
    ...(siliconflowApiKey !== undefined ? { siliconflowApiKey } : {}),
    ...(siliconflowModel !== undefined ? { siliconflowModel } : {}),
    ...(openrouterApiKey !== undefined ? { openrouterApiKey } : {}),
    ...(openrouterModel !== undefined ? { openrouterModel } : {}),
    ...(aihubmixApiKey !== undefined ? { aihubmixApiKey } : {}),
    ...(aihubmixModel !== undefined ? { aihubmixModel } : {}),
    ...(decisionRecallWorldbookConfig !== undefined ? { decisionRecallWorldbookConfig } : {}),
    ...(contextExcludeRules !== undefined ? { contextExcludeRules } : {}),
    ...(contextExcludeTags !== undefined ? { contextExcludeTags } : {}),
  };

  return normalized;
}

export const DECISION_RECALL_PROVIDER_LABELS: Record<RecallProvider, string> = {
  custom: '自定义',
  siliconflow: '硅基流动（中国）',
  openrouter: 'OpenRouter',
  aihubmix: 'AIHubMix',
  default_preset: '当前聊天预设',
};

export interface ResolvedRecallDecisionEndpoint {
  readonly provider: DecisionApiProvider;
  readonly providerLabel: string;
  readonly url: string;
  readonly apiKey: string;
  readonly model: string;
  /** '' when fully configured; otherwise '接口地址' | 'Key' | '模型名' (legacy wording). Custom endpoints may leave Key empty. */
  readonly missing: string;
  readonly endpointError?: string;
}

function finishResolvedEndpoint(
  provider: DecisionApiProvider,
  providerLabel: string,
  url: string,
  apiKey: string,
  model: string,
  requireKey: boolean,
): ResolvedRecallDecisionEndpoint {
  const endpointError = url ? validateDecisionEndpointUrl(url) : '';
  let missing = '';
  if (!url || endpointError) missing = '接口地址';
  else if (requireKey && !apiKey) missing = 'Key';
  else if (!model) missing = '模型名';
  return {
    provider,
    providerLabel,
    url,
    apiKey,
    model,
    missing,
    ...(endpointError ? { endpointError } : {}),
  };
}

/**
 * Resolves the direct Decision/SystemOne endpoint config for model recall.
 * Returns `null` when provider is `default_preset` (chat-gateway mode).
 *
 * Legacy contract: each built-in provider uses ONLY its own provider-scoped
 * key field — a generic `apiKey` (e.g. the OpenRouter key) is NEVER sent to
 * SiliconFlow/AiHubMix. Custom endpoints may leave the key empty (no-auth
 * local relays) and their URL must pass the SSRF guard with no embedded
 * credentials.
 */
export function resolveRecallDecisionEndpoint(
  settings: ExtendedChronicleRecallSettings,
): ResolvedRecallDecisionEndpoint | null {
  const effectiveProvider = settings.providerRaw ?? settings.provider;
  if (effectiveProvider === 'default_preset') {
    return null;
  }
  const providerLabel = DECISION_RECALL_PROVIDER_LABELS[effectiveProvider] ?? '自定义';
  const endpointOverride = settings.endpoint?.trim() ?? '';
  const genericModel = settings.model?.trim() ?? '';

  if (effectiveProvider === 'siliconflow') {
    return finishResolvedEndpoint(
      'siliconflow',
      providerLabel,
      endpointOverride || SILICONFLOW_DECISION_URL,
      sanitizeDecisionApiKey(settings.siliconflowApiKey ?? ''),
      settings.siliconflowModel?.trim() || genericModel || DEFAULT_SILICONFLOW_DECISION_MODEL,
      true,
    );
  }
  if (effectiveProvider === 'openrouter') {
    return finishResolvedEndpoint(
      'openrouter',
      providerLabel,
      endpointOverride || OPENROUTER_DECISION_URL,
      sanitizeDecisionApiKey(settings.openrouterApiKey ?? ''),
      settings.openrouterModel?.trim() || genericModel || DEFAULT_OPENROUTER_DECISION_MODEL,
      true,
    );
  }
  if (effectiveProvider === 'aihubmix') {
    return finishResolvedEndpoint(
      'aihubmix',
      providerLabel,
      endpointOverride || AIHUBMIX_DECISION_URL,
      sanitizeDecisionApiKey(settings.aihubmixApiKey ?? ''),
      settings.aihubmixModel?.trim() || genericModel || DEFAULT_AIHUBMIX_DECISION_MODEL,
      true,
    );
  }

  const url = settings.customUrl?.trim() || settings.customApiUrl?.trim() || endpointOverride;
  return finishResolvedEndpoint(
    'custom',
    providerLabel,
    url,
    sanitizeDecisionApiKey(settings.customApiKey ?? settings.apiKey ?? ''),
    settings.customModel?.trim() || genericModel,
    false,
  );
}

/**
 * Resolves an explicit `ApiPresetConfig` override for model recall when
 * custom/provider endpoint credentials are configured. Returns `undefined`
 * to fall back to the active recall API preset.
 */
export function buildRecallPresetOverride(
  settings: ExtendedChronicleRecallSettings,
): ApiPresetConfig | undefined {
  const resolved = resolveRecallDecisionEndpoint(settings);
  if (!resolved || !resolved.url || !resolved.model || resolved.missing === '接口地址') {
    return undefined;
  }

  return {
    id: `recall:${resolved.provider}`,
    name: `Chronicle Recall (${resolved.provider})`,
    protocol: 'openai',
    endpoint: resolved.url,
    apiKey: resolved.apiKey,
    model: resolved.model,
    stream: false,
    reasoningEffort: 'false',
    temperature: 0,
    maxTokens: 512,
    contextLimitTokens: 0,
    maxConcurrency: Math.max(1, Math.floor(settings.concurrency || 1)),
    rateLimitRpm: 0,
    customHeaders: {},
    extraPrompts: { scopeGuardTargets: [], safetyReviewTargets: [] },
    sendChannel: 'direct',
  };
}

/** True when the master recall switch is enabled. */
export function isRecallEnabled(settings: ChronicleRecallSettings): boolean {
  return settings.enabled === true;
}

/**
 * True when the local algorithm recall engine is actively participating
 * (enabled, using `'local'`, and either standalone or replacing plot recall tasks).
 */
export function isLocalRecallActive(settings: ChronicleRecallSettings): boolean {
  return (
    settings.enabled === true
    && settings.engine === 'local'
    && (settings.mode !== 'plot_replace' || settings.replacePlotRecallTasks === true)
  );
}

/**
 * True when standalone recall mode is active (`enabled && mode === 'standalone'`),
 * occupying the pre-send planning slot and pausing plot progression.
 */
export function isStandaloneRecallActive(settings: ChronicleRecallSettings): boolean {
  return settings.enabled === true && settings.mode === 'standalone';
}

/**
 * True when recall is configured to replace eligible plot recall tasks
 * (`enabled && mode === 'plot_replace' && replacePlotRecallTasks`).
 */
export function isRecallReplacingPlotTasks(settings: ChronicleRecallSettings): boolean {
  return (
    settings.enabled === true
    && settings.mode === 'plot_replace'
    && settings.replacePlotRecallTasks === true
  );
}

/**
 * True when vector/crossfire auto-retrieval should be paused — exactly when
 * local recall is actively participating (`isLocalRecallActive`): enabled,
 * local engine, and standalone or actually replacing plot recall tasks.
 * Model recall + crossfire vector retrieval can run together.
 */
export function shouldPauseVectorAutoRecall(settings: ChronicleRecallSettings): boolean {
  return isLocalRecallActive(settings);
}
