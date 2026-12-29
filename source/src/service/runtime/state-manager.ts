/**
 * service/runtime/state-manager.ts — 业务运行态 + 门控逻辑（settings、generationGate 等）
 *
 * 宿主 API 引用在 shared/host-api.ts，消费方直接从那里导入。
 */

// ═══ 业务状态 + 门控逻辑（保留在本文件） ═══

import { buildDefaultDecisionGateSettings_ACU } from '../../shared/decision-gate-defaults';
import { buildDefaultDecisionRecallSettings_ACU, isLocalRecallActive_ACU } from '../../shared/decision-recall-defaults';
import { buildDefaultAgentChoiceSettings_ACU } from '../../shared/agent-choice-defaults';
import { buildDefaultSupportAssistantSettings_ACU } from '../support-assistant/support-settings';
import { DEFAULT_CHAR_CARD_PROMPT_ACU, DEFAULT_PLOT_SETTINGS_ACU } from '../../shared/defaults-json.js';
import { DEFAULT_AUTO_UPDATE_FREQUENCY_ACU, DEFAULT_AUTO_UPDATE_THRESHOLD_ACU, DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU, DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU } from '../../shared/defaults';
import { getChatArray_ACU } from '../../data/gateways/chat-gateway';
import { captureChatPositions_ACU } from '../../shared/chat-positions';
import { logDebug_ACU, logWarn_ACU } from '../../shared/utils';
import { logAutoFillSkip_ACU } from '../../shared/trigger-diagnostics';
import { getCurrentWorldbookConfig_ACU } from '../settings/settings-readers';
import { globalMeta_ACU } from '../../data/repositories/profile-repo';

export const NEW_MESSAGE_DEBOUNCE_DELAY_ACU = 500;

// [触发修复] GENERATION_ENDED 后 AI 楼层有界物化等待参数。
// makeFirst 可能早于宿主把本轮 AI 回复追加进 chat；防抖回调发现尚未物化时，
// 最多重试 AI_MATERIALIZATION_MAX_RETRIES_ACU 次、每次间隔
// AI_MATERIALIZATION_RETRY_DELAY_MS_ACU，最大额外等待 300ms。
// 正常精确命中路径零等待，不影响既有响应。
export const AI_MATERIALIZATION_MAX_RETRIES_ACU = 3;
export const AI_MATERIALIZATION_RETRY_DELAY_MS_ACU = 100;

export let pendingBaseStatePlacement_ACU = false;
export let suppressWorldbookInjectionInGreeting_ACU = false;

export const loopState_ACU = {
  isLooping: false,
  isRetrying: false,
  timerId: null as ReturnType<typeof setTimeout> | null,
  retryCount: 0,
  startTime: 0,
  totalDuration: 0,
  tickInterval: null as ReturnType<typeof setInterval> | null,
  awaitingReply: false,
};

export const planningGuard_ACU = {
  inProgress: false,
  ignoreNextGenerationEndedCount: 0,
};

export let abortController_ACU: any = null;
export let isProcessing_Plot_ACU = false;
export let tempPlotToSave_ACU: any = null;
export let pendingFinalGenerationGreenlights_ACU: any[] = [];

export const USER_SEND_TRIGGER_TTL_MS_ACU = 12000;
export const GENERATION_CONTEXT_TTL_MS_ACU = 60000;
/**
 * 前台生成（非 dry-run、非 quiet）上下文的有效期。思考档开高时一次生成常超过 60 秒（issue #2 日志里
 * 重新生成跑了 94～108 秒）：上下文过期后 ENDED 变成无配对，而 TT 消息没有 message_id、重新生成前后
 * AI 楼数又不变，会被无配对收紧当成外部插件的假 ENDED 丢掉，自动填表不跑。
 * 前台生成在宿主上不会并发，旧的未闭合前台上下文由下一次前台 STARTED 顶掉（见 recordGenerationContext_ACU），
 * 所以放长有效期不会让早退生成留下的残留上下文把后续 ENDED 拖成歧义。
 */
export const FOREGROUND_GENERATION_CONTEXT_TTL_MS_ACU = 30 * 60_000;

export interface GenerationContext_ACU {
  seq: number;
  type: any;
  params: any;
  dryRun: any;
  at: number;
  /** [配对零产出证据] GENERATION_STARTED 时刻冻结的 AI 楼扩展签名；仅配对携带，缺席即无证据 */
  preSignature?: AiFloorSignatureEx_ACU | null;
}

/**
 * [152 收紧] 「新 AI 楼证据」签名：GENERATION_ENDED 到达时聊天里 AI 楼层的规模与末楼身份。
 * 口径与 service/table/auto-fill-echo-guard.ts resolveLatestAiFloor_ACU 完全一致
 * （宽档 AI 楼 = 非 user、非 is_system、非 role:'tool'，含 narrator 系统楼；见 shared/ai-floor）；
 * 由调用方（init 的 GENERATION_ENDED 监听器）读一次
 * 聊天数组算好后传进门控，门控自身不碰 chat-gateway，避免依赖反向。
 */
export interface AiFloorSignature_ACU {
  aiFloorCount: number;
  latestAiMessageId: number | null;
}

/**
 * [配对零产出证据] AI 楼扩展签名：AiFloorSignature_ACU（楼数 + 最新 AI 楼 id，与
 * auto-fill-echo-guard 同口径）+ 最新 AI 楼 mes 的同步内容哈希（mes 缺失/非字符串时为 null）。
 * 由 GENERATION_STARTED 监听器冻结并随 GenerationContext.preSignature 带到 ENDED 配对路径。
 */
export interface AiFloorSignatureEx_ACU extends AiFloorSignature_ACU {
  latestContentHash: string | null;
}

export const generationGate_ACU = {
  lastUserMessageId: null as number | null,
  lastUserMessageText: '',
  lastUserMessageAt: 0,
  lastUserSendIntentAt: 0,
  // 保留给旧调用方和诊断；自动填表不能再仅依赖这个可被其他插件覆写的单槽。
  lastGeneration: null as GenerationContext_ACU | null,
  generationSeq: 0,
  activeGenerations: [] as GenerationContext_ACU[],
  // 并发 STARTED/ENDED 在 TT 事件面上没有可关联 id；一旦无法唯一配对，
  // 在同一批上下文 TTL 内 fail closed，防止后续无配对事件误开普通自动链。
  generationEndMatchQuarantineUntil_ACU: 0,
  // [152 收紧] 上一次门控「放行」时的 AI 楼签名；null = 启动后尚未放行过（此时无配对 ENDED 保守放行）。
  lastEndedFloorSignature_ACU: null as AiFloorSignature_ACU | null,
  // 切换 / 新建聊天后为 true，直到立起新聊天的签名基线：宿主载入聊天时收起停止按钮也会派发无配对 ENDED，
  // 此时拿旧聊天的签名比对必然「有新楼」，会对新聊天的最新楼误开自动链（填表 + 正文替换）。
  awaitingChatBaseline_ACU: false,
  // 等基线只在切聊天后很短的窗口内有效：宿主载入时的那条 ENDED 若没来，过期作废，
  // 不能把很久之后一次真实回复（上下文过期变成无配对）误当基线吞掉。
  awaitingChatBaselineUntil_ACU: 0,
};

const CHAT_BASELINE_WINDOW_MS_ACU = 10_000;

/** CHAT_CHANGED 时调用：下一条无配对 ENDED 只用来立新聊天的签名基线，不放行。 */
export function markChatChangedForEndedGate_ACU(): void {
  generationGate_ACU.awaitingChatBaseline_ACU = true;
  generationGate_ACU.awaitingChatBaselineUntil_ACU = Date.now() + CHAT_BASELINE_WINDOW_MS_ACU;
  generationGate_ACU.lastEndedFloorSignature_ACU = null;
  generationGate_ACU.generationEndMatchQuarantineUntil_ACU = 0;
}

export function markUserSendIntent_ACU() {
  generationGate_ACU.lastUserSendIntentAt = Date.now();
}

export function isRecentUserSendIntent_ACU() {
  if (!generationGate_ACU.lastUserSendIntentAt) return false;
  return (Date.now() - generationGate_ACU.lastUserSendIntentAt) <= USER_SEND_TRIGGER_TTL_MS_ACU;
}

export function recordLastUserSend_ACU(messageId: any) {
  try {
    const chat = getChatArray_ACU();
    const msg = (chat && typeof messageId === 'number') ? chat[messageId] : null;
    if (!msg || !msg.is_user) return;
    generationGate_ACU.lastUserMessageId = messageId;
    generationGate_ACU.lastUserMessageText = String(msg.mes || '');
    generationGate_ACU.lastUserMessageAt = Date.now();
  } catch (e) {
    // ignore
  }
}

/** 前台生成：会显示停止按钮、宿主同一时刻只有一个（dry-run 与 quiet 不算）。 */
function isForegroundGenerationContext_ACU(context: GenerationContext_ACU): boolean {
  return !context.dryRun && !isQuietLikeGeneration_ACU(context.type, context.params);
}

/** 是否有正文生成在途（quiet / dryRun / 插件自动触发的不算）：在途时自动填表与正文替换不启动。 */
export function hasActiveForegroundGeneration_ACU(): boolean {
  removeExpiredGenerationContexts_ACU();
  return generationGate_ACU.activeGenerations.some(context => isForegroundGenerationContext_ACU(context)
    && !context.params?.automatic_trigger);
}

function removeExpiredGenerationContexts_ACU(now = Date.now()): void {
  generationGate_ACU.activeGenerations = generationGate_ACU.activeGenerations.filter(context => {
    const ttl = isForegroundGenerationContext_ACU(context) ? FOREGROUND_GENERATION_CONTEXT_TTL_MS_ACU : GENERATION_CONTEXT_TTL_MS_ACU;
    return context.at >= now - ttl;
  });
}

export function recordGenerationContext_ACU(type: any, params: any, dryRun: any, preSignature?: AiFloorSignatureEx_ACU | null): GenerationContext_ACU {
  const context: GenerationContext_ACU = {
    seq: ++generationGate_ACU.generationSeq,
    type,
    params,
    dryRun,
    at: Date.now(),
  };
  // [配对零产出证据] 仅当调用方显式传入第 4 参才落盘；旧三参调用形状逐字不变（无该键）。
  if (preSignature !== undefined) context.preSignature = preSignature;
  removeExpiredGenerationContexts_ACU(context.at);
  if (isForegroundGenerationContext_ACU(context)) {
    // 新的前台生成开始 ⇒ 之前未闭合的前台上下文（早退生成只发了 STARTED）已不可能再收到 ENDED。
    generationGate_ACU.activeGenerations = generationGate_ACU.activeGenerations
      .filter(existing => !isForegroundGenerationContext_ACU(existing));
  }
  generationGate_ACU.activeGenerations.push(context);
  generationGate_ACU.lastGeneration = context;
  return context;
}

/**
 * 丢掉栈顶未闭合的 dry-run 上下文，返回下一条真实上下文（或 null）。
 *
 * ⚠️ 为什么必须丢（2026-09-15）：宿主对 dry-run 生成（token 计数）只派发 GENERATION_STARTED、
 * 不派发配对的 GENERATION_ENDED——GENERATION_ENDED 的唯一 emit 点是 hideStopButton，而它带
 * NOOP 守卫（停止按钮从未显示就什么都不做），dry-run 秒回、按钮从不显示。这类上下文永远等不到
 * 自己的 ended，一旦压在栈顶就会把下一条**真实** ENDED/STOPPED 配错（ENDED 侧表现为自动填表与
 * 自动正文替换被静默跳过、只留 debug 级 quiet_or_background_generation；STOPPED 侧表现为把 dry 的
 * seq 交给续写桥、等待轮不转 retry_ready）。dry-run 不产楼，其上下文对配对本无价值，故直接丢弃。
 * 前提来源：本仓既有注释（GENERATION_ENDED 唯一 emit 点是 hideStopButton）＋ TT `src/scripts/macros.js`
 * 的 `(type, _params, isDryRun) => { if (isDryRun) return; ... }`（证明 dry-run STARTED 确实会发）
 * ＋ 上游姊妹插件 biotracker PR #12 在两宿主上的实测结论（dry-run 只 STARTED 不闭合、靠自愈兜底）。
 * quiet 刻意不在此列：quiet 是真实耗时的生成、会显示停止按钮因而有配对的 ended，既有判定依赖它。
 *
 * 口径用真值而非 `=== true`，与同文件 shouldProcessPlot／shouldProcessSummaryVectorIndex／
 * shouldProcessAutoTableUpdate 的 `if (dryRun)` 保持一致：宿主若把 dryRun 传成非布尔真值，
 * 两处判定必须同进同退，否则仍会「配错但不丢」。
 */
function popUnclosedDryRunContexts_ACU(): GenerationContext_ACU | null {
  let context = generationGate_ACU.activeGenerations.pop() || null;
  while (context && context.dryRun) {
    logDebug_ACU('[状态管理] 丢弃未闭合的 dry-run 生成上下文（dry-run 只发 STARTED、不发 ENDED）');
    context = generationGate_ACU.activeGenerations.pop() || null;
  }
  return context;
}

/**
 * 宿主的 GENERATION_STOPPED 不携带 generation id，只能关闭最近一个未结束生成。
 * 这比让陈旧上下文持续污染下一次 GENERATION_ENDED 更安全。
 * 未闭合的 dry-run 上下文一并丢弃：dry-run 不可能被「停止」（它没有停止按钮），
 * 被它占住栈顶只会让真实被停的那一轮拿不到自己的 seq。
 */
export function discardLatestGenerationContext_ACU(): GenerationContext_ACU | null {
  removeExpiredGenerationContexts_ACU();
  return popUnclosedDryRunContexts_ACU();
}

export function isQuietLikeGeneration_ACU(type: any, params: any) {
  if (type === 'quiet') return true;
  if (params && typeof params.quiet_prompt === 'string' && params.quiet_prompt.trim().length > 0) return true;
  return false;
}

export function isRecentUserSend_ACU() {
  if (!generationGate_ACU.lastUserMessageAt) return false;
  return (Date.now() - generationGate_ACU.lastUserMessageAt) <= USER_SEND_TRIGGER_TTL_MS_ACU;
}

function hasFreshUserGenerationTrigger_ACU() {
  const chat = getChatArray_ACU();
  const id = generationGate_ACU.lastUserMessageId;
  const msg = (chat && typeof id === 'number') ? chat[id] : null;
  const hasFreshUserMessage = !!(msg && msg.is_user && id === (chat.length - 1) && isRecentUserSend_ACU());
  const hasFreshIntent = isRecentUserSendIntent_ACU();
  return { hasFreshUserMessage, hasFreshIntent, result: hasFreshUserMessage || hasFreshIntent };
}

// ═══ 被本库停发的那次发送 ═══
// 召回或剧情规划失败时本库停掉发送、保留用户楼并提示「重新生成」。重新生成默认不跑召回与规划
// （那是对同一条输入重抽回复），但这一次输入从未真正拿到记忆与规划，必须补跑，否则重试照样残缺。
let stoppedSendRetryChatKey_ACU: string | null = null;

export function markStoppedSendForRetry_ACU(): void {
  stoppedSendRetryChatKey_ACU = String(currentChatFileIdentifier_ACU ?? '');
}

export function clearStoppedSendRetry_ACU(): void {
  stoppedSendRetryChatKey_ACU = null;
}

/** 本次重新生成是否是在重试本库刚停掉的那次发送（同一聊天）。 */
export function isRetryOfStoppedSend_ACU(type: any): boolean {
  return type === 'regenerate'
    && stoppedSendRetryChatKey_ACU !== null
    && stoppedSendRetryChatKey_ACU === String(currentChatFileIdentifier_ACU ?? '');
}

export function shouldProcessPlotForGeneration_ACU(type: any, params: any, dryRun: any) {
  if (dryRun) return false;
  if (!settings_ACU?.plotSettings?.enabled) return false;
  if (isQuietLikeGeneration_ACU(type, params)) return false;
  if (params?.automatic_trigger) return false;
  if (isRetryOfStoppedSend_ACU(type)) return true;
  const fresh = hasFreshUserGenerationTrigger_ACU();
  logDebug_ACU(`[状态管理] shouldProcessPlot: type=${type}, dryRun=${dryRun}, freshMsg=${fresh.hasFreshUserMessage}, freshIntent=${fresh.hasFreshIntent}, result=${fresh.result}`);
  return fresh.result;
}

/** 决策召回「单独召回」时发送前是否要跑（占用剧情推进的规划位，剧情推进暂停）；口径同剧情推进。 */
export function shouldProcessDecisionRecallForGeneration_ACU(type: any, params: any, dryRun: any) {
  if (dryRun) return false;
  const decisionRecall = settings_ACU?.decisionRecallSettings;
  if (decisionRecall?.enabled !== true || decisionRecall?.mode === 'plot_task') return false;
  if (isQuietLikeGeneration_ACU(type, params)) return false;
  if (params?.automatic_trigger) return false;
  if (isRetryOfStoppedSend_ACU(type)) return true;
  const fresh = hasFreshUserGenerationTrigger_ACU();
  logDebug_ACU(`[状态管理] shouldProcessDecisionRecall: type=${type}, freshMsg=${fresh.hasFreshUserMessage}, freshIntent=${fresh.hasFreshIntent}, result=${fresh.result}`);
  return fresh.result;
}

export function shouldProcessSummaryVectorIndexForGeneration_ACU(type: any, params: any, dryRun: any) {
  if (dryRun || isLocalRecallActive_ACU(settings_ACU?.decisionRecallSettings)) return false;
  const retryOfStoppedSend = isRetryOfStoppedSend_ACU(type);
  if (type === 'regenerate' && !retryOfStoppedSend) return false;
  if (isQuietLikeGeneration_ACU(type, params)) return false;
  if (params?.automatic_trigger) return false;
  const worldbookConfig = getCurrentWorldbookConfig_ACU();
  const globalEnabled = globalMeta_ACU?.summaryVectorIndexModeGlobal === true;
  const worldbookProjectionEnabled = worldbookConfig.summaryVectorIndexModeEnabled === true;
  if (!globalEnabled) {
    logDebug_ACU(`[状态管理] shouldProcessSummaryVectorIndex: type=${type}, dryRun=${dryRun}, globalEnabled=false, worldbookProjection=${worldbookProjectionEnabled}, result=false`);
    return false;
  }
  if (retryOfStoppedSend) return true;
  const fresh = hasFreshUserGenerationTrigger_ACU();
  logDebug_ACU(`[状态管理] shouldProcessSummaryVectorIndex: type=${type}, dryRun=${dryRun}, globalEnabled=${globalEnabled}, worldbookProjection=${worldbookProjectionEnabled}, freshMsg=${fresh.hasFreshUserMessage}, freshIntent=${fresh.hasFreshIntent}, result=${fresh.result}`);
  return fresh.result;
}

export type GenerationEndedMatchStatus_ACU = 'matched' | 'none' | 'ambiguous';

export interface GenerationEndedMatchResult_ACU {
  status: GenerationEndedMatchStatus_ACU;
  context: GenerationContext_ACU | null;
}

function isGenerationEndMatchQuarantined_ACU(now = Date.now()): boolean {
  const until = generationGate_ACU.generationEndMatchQuarantineUntil_ACU;
  if (!until) return false;
  if (now < until) return true;
  generationGate_ACU.generationEndMatchQuarantineUntil_ACU = 0;
  return false;
}

function isSameAiFloorSignatureEx_ACU(
  previous: AiFloorSignatureEx_ACU | null | undefined,
  current: AiFloorSignatureEx_ACU | null | undefined,
): boolean {
  return isSameAiFloorSignature_ACU(previous, current)
    && previous?.latestContentHash === current?.latestContentHash;
}

/**
 * 消费与本次 GENERATION_ENDED 对应的生成上下文。
 *
 * TT 的 GENERATION_STARTED/ENDED 不携带可关联的 generation id；同时存在多个在飞生成时，
 * LIFO 不能证明 ENDED 属于 normal 还是 quiet。这里只在活动上下文唯一时配对；多上下文时
 * 用各自 preSignature 与 ENDED 签名做诊断，但无法形成唯一证明便 fail closed，并清空
 * 已失去归属的上下文。短 TTL 隔离后续无配对 ENDED，避免它们被误当普通前台生成。
 */
export function resolveGenerationContextForEnded_ACU(
  endedSignature?: AiFloorSignatureEx_ACU | null,
): GenerationEndedMatchResult_ACU {
  const now = Date.now();
  removeExpiredGenerationContexts_ACU(now);
  const quarantined = isGenerationEndMatchQuarantined_ACU(now);

  // dry-run 只有 STARTED、没有 ENDED；它们不参与任何配对，位置在栈底也不能留下幽灵。
  const candidates = generationGate_ACU.activeGenerations.filter(context => !context.dryRun);
  generationGate_ACU.activeGenerations = candidates;
  if (candidates.length === 0) {
    if (quarantined) return { status: 'ambiguous', context: null };
    const legacyContext = generationGate_ACU.generationSeq === 0 ? generationGate_ACU.lastGeneration : null;
    return legacyContext
      ? { status: 'matched', context: legacyContext }
      : { status: 'none', context: null };
  }
  if (candidates.length === 1) {
    const context = candidates[0];
    generationGate_ACU.activeGenerations = [];
    // 歧义发生时已清空旧活动列表；此刻唯一候选必为歧义后新发起的生成，正常放行并解除隔离。
    generationGate_ACU.generationEndMatchQuarantineUntil_ACU = 0;
    return { status: 'matched', context };
  }

  const changedSinceStart = candidates.filter(context => (
    context.preSignature
    && endedSignature
    && !isSameAiFloorSignatureEx_ACU(context.preSignature, endedSignature)
  )).length;
  generationGate_ACU.activeGenerations = [];
  generationGate_ACU.generationEndMatchQuarantineUntil_ACU = now + GENERATION_CONTEXT_TTL_MS_ACU;
  logDebug_ACU(
    `[状态管理] GENERATION_ENDED 配对歧义 fail closed: active=${candidates.length}`
    + `, preSignatureChanged=${changedSinceStart}, endedSignature=${endedSignature ? 'present' : 'missing'}`,
  );
  return { status: 'ambiguous', context: null };
}

/** 兼容只需要 context 的旧调用方；需要区分 none/ambiguous 的生产入口必须使用 resolver。 */
export function consumeGenerationContextForEnded_ACU(
  endedSignature?: AiFloorSignatureEx_ACU | null,
): GenerationContext_ACU | null {
  return resolveGenerationContextForEnded_ACU(endedSignature).context;
}

/**
 * 两份 AI 楼签名是否完全相同（楼数与最新 AI 楼 message_id 都相等）。
 * 任一侧拿不出签名一律判「不相同」= 没有可比证据 = 放行：收紧只发生在两侧都有签名的时候。
 */
function isSameAiFloorSignature_ACU(
  previous: AiFloorSignature_ACU | null | undefined,
  current: AiFloorSignature_ACU | null | undefined,
): boolean {
  if (!previous || !current) return false;
  return previous.aiFloorCount === current.aiFloorCount
    && previous.latestAiMessageId === current.latestAiMessageId;
}

/**
 * 门控放行后记下当次 AI 楼签名（配对放行与无配对放行都记；任何一种拒绝都不记）。
 * 调用方没读聊天数组（签名 undefined/null）时保持既有签名，绝不抹掉已有证据。
 * 存副本而不是持有引用：调用方可能复用同一个对象。
 */
function rememberEndedFloorSignature_ACU(current: AiFloorSignature_ACU | null | undefined): void {
  if (!current) return;
  if (typeof current.aiFloorCount !== 'number' || Number.isNaN(current.aiFloorCount)) return;
  generationGate_ACU.lastEndedFloorSignature_ACU = {
    aiFloorCount: current.aiFloorCount,
    latestAiMessageId: current.latestAiMessageId ?? null,
  };
}

/** 记录「无配对 + 零产出」丢弃；诊断日志本身异常不得改变门控结论。 */
function logUnpairedEndedWithoutNewFloor_ACU(current: AiFloorSignature_ACU): void {
  try {
    logAutoFillSkip_ACU('unpaired_ended_no_new_output', {
      aiFloorCount: current.aiFloorCount,
      latestAiMessageId: current.latestAiMessageId ?? null,
    });
  } catch (error) {
    // 日志通道异常时按已丢弃处理，不反噬判定。
  }
}

/**
 * @param context 调用方已消费的生成上下文；省略时门控自行消费（历史调用形状）。
 * @param currentSignature [152 收紧] 本次 ended 时刻的 AI 楼签名。只在「无配对上下文」分支参与判定：
 *                 与上次放行的签名完全相同 → 期间没有任何新 AI 楼产出 → 判定为外部插件假 ended，丢弃。
 *                 不传（undefined/null）时行为与收紧前逐字一致。
 */
export function shouldProcessAutoTableUpdateForGenerationEnded_ACU(
  context?: GenerationContext_ACU | null,
  currentSignature?: AiFloorSignature_ACU | null,
) {
  // f425367：认领分支不再短路 return——续写桥只管归属确认/标签校验/自动续轮，
  // 填表与正文优化按各自时机独立触发；调用方可显式传入已消费的 context 复用判定。
  const g = context === undefined ? consumeGenerationContextForEnded_ACU() : context;
  if (isGenerationEndMatchQuarantined_ACU()) return false;
  if (!g) {
    // [152 收紧] 宿主 GENERATION_ENDED 唯一 emit 点是 hideStopButton，外部插件（酒馆助手 generate/generateRaw、
    // sr 提示词查看器直接 Generate + stopGeneration、MVU 额外模型收尾）都会凭空派发 ended。这类事件没有配对的
    // 生成上下文，此前一律放行去拉自动链（填表 + 正文替换），而 W1/W3 判重拦不住「该楼未处理过 / 首轮在飞」，
    // 于是查看器一开就白烧一轮 AI。现在要求「新 AI 楼证据」：签名与上次放行完全相同即零产出 → 源头丢弃。
    // 签名缺失（启动后首次、调用方未读聊天数组）继续保守放行；配对上下文（g 存在）的判定路径一字不动。
    if (generationGate_ACU.awaitingChatBaseline_ACU && Date.now() > generationGate_ACU.awaitingChatBaselineUntil_ACU) {
      generationGate_ACU.awaitingChatBaseline_ACU = false;
    }
    if (currentSignature && generationGate_ACU.awaitingChatBaseline_ACU) {
      generationGate_ACU.awaitingChatBaseline_ACU = false;
      rememberEndedFloorSignature_ACU(currentSignature);
      logUnpairedEndedWithoutNewFloor_ACU(currentSignature);
      return false;
    }
    if (currentSignature && isSameAiFloorSignature_ACU(generationGate_ACU.lastEndedFloorSignature_ACU, currentSignature)) {
      logUnpairedEndedWithoutNewFloor_ACU(currentSignature);
      return false;
    }
    rememberEndedFloorSignature_ACU(currentSignature);
    return true;
  }
  // 纵深防御：dry-run 上下文现在已在弹栈时被丢弃（见 popUnclosedDryRunContexts_ACU），
  // 故这是**仅显式传入 dry 上下文时可达**（生产路径只剩测试，调用方 init.ts 传的是弹栈结果）。
  // 保留是因为它表达的是判定语义本身：dry-run 轮次不该拉自动链。
  if (g.dryRun) return false;
  if (isQuietLikeGeneration_ACU(g.type, g.params)) return false;
  if (g.params?.automatic_trigger) return false;
  // 新聊天里的真实生成：其签名即新基线
  generationGate_ACU.awaitingChatBaseline_ACU = false;
  rememberEndedFloorSignature_ACU(currentSignature);
  return true;
}

// ═══ 业务运行时状态 ═══
export let coreApisAreReady_ACU = false;
export let allChatMessages_ACU: any[] = [];
export let lastTotalAiMessages_ACU = 0;
export let currentChatFileIdentifier_ACU: any = 'unknown_chat_init';
export let currentJsonTableData_ACU: any = null;
export let independentTableStates_ACU: any = {};

export let settings_ACU: any = {
    apiConfig: { url: '', apiKey: '', model: '', max_tokens: 60000, temperature: 1.0, promptPostProcessing: 'strict', customApiFormat: 'openai_compat' },
    apiMode: 'custom',
    tavernProfile: '',
    streamingEnabled: false,
    apiPresets: [],
    decisionApiPresets: [],
    decisionApiPresetsMigrationVersion: 1,
    defaultApiPresetName: '',
    apiPresetBindingsByChat: {},
    tableApiPreset: '',
    plotApiPreset: '',
    discardUnauthorizedTableEditsEnabled: true,
    // 填表原生工具调用（可选项，默认关闭）：开启且非流式时填表挂载 table_sql 工具。
    tableFillNativeToolsEnabled: false,
    // [剧情推进] 按剧情任务ID保存的任务级 API 预设覆盖（key=taskId, value=presetName）
    // 不保存入聊天记录或剧情推进预设，只写进插件全局设置。
    plotTaskApiPresetOverridesById: {} as Record<string, string>,
    // [新增] 按表格名称保存的表级 API 预设覆盖（key=标准化表名, value=presetName）
    tableApiPresetOverridesByName: {} as Record<string, string>,
    charCardPrompt: DEFAULT_CHAR_CARD_PROMPT_ACU,
    // [AI 改表助手] 可编辑提示词卡片段（空数组 = 使用默认硬编码提示词）
    templateAssistantPromptSegments: [] as any[],
    autoUpdateThreshold: DEFAULT_AUTO_UPDATE_THRESHOLD_ACU,
    autoUpdateFrequency: DEFAULT_AUTO_UPDATE_FREQUENCY_ACU,
    autoUpdateTokenThreshold: DEFAULT_AUTO_UPDATE_TOKEN_THRESHOLD_ACU,
    tableFillMinResponseLength: DEFAULT_TABLE_FILL_MIN_RESPONSE_LENGTH_ACU,
    updateBatchSize: 3,
    maxConcurrentGroups: 1,
    autoUpdateEnabled: true,
    standardizedTableFillEnabled: true,
    toastMuteEnabled: false,
    plotSettings: JSON.parse(JSON.stringify(DEFAULT_PLOT_SETTINGS_ACU)),
    plotPresetBindings: {},
    currentTemplatePresetName: '',
    tableTemplateDefaultsRefreshVersion: '',
    tableFillPromptForceDefaultVersion: '',
    templateAssistantPromptForceDefaultVersion: '',
    tableContextExtractTags: '',
    tableContextExtractRules: [],
    tableContextExcludeTags: '',
    tableContextExcludeRules: [],
    tableEditLastPairOnly: true,
    tableMaxRetries: 3,
    importSplitSize: 10000,
    skipUpdateFloors: 0,
    retainRecentLayers: 100,
    tableKeyOrder: [],
    manualSelectedTables: [],
    hasManualSelection: false,
    importSelectedTables: [],
    hasImportTableSelection: false,
    tableUpdateLocks: {},
    specialIndexLocks: {},
    importWorldbookTarget: '',
    importPromptExcludeImportedWorldbookEntries: true,
    zeroTkOccupyModeDefault: false,
    dataIsolationEnabled: false,
    dataIsolationCode: '',
    dataIsolationHistory: [],
    promptTemplateSettings: {
      enabled: true,
      maxNestingDepth: 10,
      debugMode: false
    },
    tokenSavings: { enabled: false, autoChronicle: false, concurrency: 2 },
    contentOptimizationSettings: {
      enabled: false,
      apiPreset: '',
      seamlessMode: true,
      autoApply: true,
      showDiff: true,
      ignoreMvuUpdate: false,
      decisionGate: buildDefaultDecisionGateSettings_ACU(),
      minLength: 100,
      maxOptimizations: 10,
      loopCount: 1,
      retryCount: 3,
      promptGroup: [],
    },
    decisionRecallSettings: buildDefaultDecisionRecallSettings_ACU(),
    agentChoiceSettings: buildDefaultAgentChoiceSettings_ACU(),
    supportAssistantSettings: buildDefaultSupportAssistantSettings_ACU(),
    characterSettings: {},
};

export function getCurrentIsolationKey_ACU() {
    return settings_ACU.dataIsolationEnabled ? (settings_ACU.dataIsolationCode || '') : '';
}

// ═══ Setter 函数 ═══
export function _set_settings_ACU(v: any) { settings_ACU = v; }
export function _set_currentJsonTableData_ACU(v: any) { currentJsonTableData_ACU = v; }
export function _set_currentChatFileIdentifier_ACU(v: any) {
  logDebug_ACU(`[状态管理] 切换聊天标识: ${currentChatFileIdentifier_ACU} -> ${v}`);
  currentChatFileIdentifier_ACU = v;
}
export function _set_coreApisAreReady_ACU(v: any) {
  logDebug_ACU(`[状态管理] coreApisAreReady: ${v}`);
  coreApisAreReady_ACU = v;
}
export function _set_allChatMessages_ACU(v: any) { allChatMessages_ACU = v; }
export function _set_lastTotalAiMessages_ACU(v: any) { lastTotalAiMessages_ACU = v; }
export function _set_isProcessing_Plot_ACU(v: any) { isProcessing_Plot_ACU = v; }
export function _set_abortController_ACU(v: any) { abortController_ACU = v; }
export function _set_tempPlotToSave_ACU(v: any) { tempPlotToSave_ACU = v; }
export function _set_pendingFinalGenerationGreenlights_ACU(v: any) { pendingFinalGenerationGreenlights_ACU = Array.isArray(v) ? v : []; }
export function _set_pendingBaseStatePlacement_ACU(v: any) { pendingBaseStatePlacement_ACU = v; }
export function _set_suppressWorldbookInjectionInGreeting_ACU(v: any) { suppressWorldbookInjectionInGreeting_ACU = v; }
export function _set_independentTableStates_ACU(v: any) { independentTableStates_ACU = v; }

// ═══ 自动/手动填表运行态 ═══
export let isAutoUpdatingCard_ACU = false;
export let wasStoppedByUser_ACU = false;
// 用户停止会使当前自动填表代次失效；排队中的旧回调必须携带并校验停止代次。
let autoFillStopEpoch_ACU = 0;
export let autoFillDebounceTimer_ACU: any = null;
export let chatMutationDebounceTimer_ACU: any = null;
export let currentAbortController_ACU: any = null;
export let activeAbortControllers_ACU = new Set<any>();
export let manualExtraHint_ACU = '';

/** 剧情推进登记的请求；终止填表时不应连带中止它们。 */
const plotOwnedAbortControllers_ACU = new WeakSet<object>();

export function trackAbortController_ACU(controller: any, owner?: 'plot') {
    if (!controller) return;
    activeAbortControllers_ACU.add(controller);
    if (owner === 'plot' && typeof controller === 'object') plotOwnedAbortControllers_ACU.add(controller);
}
export function untrackAbortController_ACU(controller: any) {
    if (controller) activeAbortControllers_ACU.delete(controller);
}
/**
 * 中止登记的在飞请求。keepPlot：只中止填表相关请求（用户终止填表时用），剧情推进请求保留。
 */
export function abortAllActiveRequests_ACU(options: { keepPlot?: boolean } = {}) {
    const targets = [...activeAbortControllers_ACU].filter(controller =>
        !(options.keepPlot && typeof controller === 'object' && plotOwnedAbortControllers_ACU.has(controller)));
    logWarn_ACU(`[状态管理] abortAllActiveRequests: 中止 ${targets.length} 个活跃请求${options.keepPlot ? '（保留剧情推进请求）' : ''}`);
    targets.forEach(controller => {
        try { controller.abort(); } catch (e) {}
        activeAbortControllers_ACU.delete(controller);
    });
}

// ═══ 全局「聊天变更」中止信号（仅切聊天 CHAT_CHANGED 时中止在飞的依赖楼层的 API 调用） ═══
// 注意：删楼 / 滑动（MESSAGE_DELETED / MESSAGE_SWIPED）不经这里整体中止：在途填表请求按各自目标楼层
// 单独判定、只中止失效的那些（table-fill-target-watch）；其余由各写回路径自己校验目标（如正文优化的消息写回目标快照）。
let chatMutationAbortController_ACU: AbortController | null = null;

/** 获取当前聊天变更中止信号（供依赖楼层的调用方监听：楼层变化即中止） */
export function getChatMutationAbortSignal_ACU(): AbortSignal | null {
    if (typeof AbortController === 'undefined') return null;
    if (!chatMutationAbortController_ACU) chatMutationAbortController_ACU = new AbortController();
    return chatMutationAbortController_ACU.signal;
}

/** 切聊天（CHAT_CHANGED，唯一调用点）：中止所有在飞的依赖楼层调用，并重建信号供下一轮使用 */
export function abortOnChatMutation_ACU() {
    logWarn_ACU('[状态管理] 切换聊天：中止在飞的依赖楼层 API 调用');
    if (chatMutationAbortController_ACU) {
        try { chatMutationAbortController_ACU.abort(); } catch (e) {}
        chatMutationAbortController_ACU = null;
    }
    abortAllActiveRequests_ACU();
}

export function _set_currentAbortController_ACU(v: any) { currentAbortController_ACU = v; }
export function _set_isAutoUpdatingCard_ACU(v: any, expectedRun?: number): number {
  if (expectedRun !== undefined && !isTableFillRunCurrent_ACU(expectedRun)) return fillRunSeq_ACU;
  if (v && !isAutoUpdatingCard_ACU) {
    fillRunSeq_ACU += 1;
    fillRunChatPositions_ACU = captureChatPositions_ACU(getChatArray_ACU() || []);
  }
  const runEnded = !v && !!isAutoUpdatingCard_ACU;
  // 本轮结束（「正在填表」被持有者放开）才解除终止锁存
  if (!v) {
    tableFillStopLatched_ACU = false;
    fillRunChatPositions_ACU = null;
  }
  isAutoUpdatingCard_ACU = v;
  if (runEnded) notifyTableFillRunEnded_ACU();
  return fillRunSeq_ACU;
}

// 一轮填表开始时记下的楼层：计划里只有楼号，切聊天（宿主复用同一个 chat 数组）或删楼后，
// 后续组 / 批再按楼号读上下文、写结果，就会写到别的楼层甚至别的聊天。
let fillRunChatPositions_ACU: ((lastIndex?: number) => boolean) | null = null;

/**
 * 本轮填表的后续批次开跑前核对：0..lastIndex 的楼号是否仍对应本轮开始时的那些消息（之后追加的新楼不算）。
 * 对不上就停掉本轮剩余批次——下一轮自动填表会按历史缺口补上。不在填表中时恒为 true。
 */
export function fillRunTargetsStillInPlace_ACU(lastIndex: number): boolean {
  return !fillRunChatPositions_ACU || fillRunChatPositions_ACU(lastIndex);
}

// 一轮填表结束的订阅（自动填表、手动填表、追平都经「正在填表」标志收口）。
const tableFillRunEndedListeners_ACU = new Set<() => void>();

/** 订阅「一轮填表结束」，返回取消订阅函数。 */
export function onTableFillRunEnded_ACU(listener: () => void): () => void {
  tableFillRunEndedListeners_ACU.add(listener);
  return () => { tableFillRunEndedListeners_ACU.delete(listener); };
}

function notifyTableFillRunEnded_ACU(): void {
  // 复位发生在编排器的 finally 里：订阅者出错不能打断收尾、改写填表结果
  for (const listener of [...tableFillRunEndedListeners_ACU]) {
    try { listener(); } catch (error) { logWarn_ACU('[状态管理] 填表结束订阅者出错:', error); }
  }
}

// 「终止填表」锁存：wasStoppedByUser_ACU 会被新一轮填表开跑、宿主新生成复位，单靠它，被终止的那轮
// 可能在批次 / 分组 / 重试之间「复活」。锁存只在本轮结束时解除。
let tableFillStopLatched_ACU = false;
let fillRunSeq_ACU = 0;
// 每点一次「终止」加一：手动填表在「正在填表」置位前（规划、清理阶段）就可能被终止，届时还没有可锁存的轮次
let tableFillStopSeq_ACU = 0;
const TABLE_FILL_STOP_FORCE_RELEASE_MS_ACU = 30_000;

/** 用户点「终止」填表：终止本轮当前与后续全部批次。不立即放开「正在填表」，免得旧轮收尾时新一轮叠进来。 */
export function requestTableFillStop_ACU(): void {
  tableFillStopSeq_ACU += 1;
  _set_wasStoppedByUser_ACU(true);
  if (isAutoUpdatingCard_ACU) tableFillStopLatched_ACU = true;
  // 只终止填表请求，不连带中止正在进行的剧情推进规划
  abortAllActiveRequests_ACU({ keepPlot: true });
  // 兜底：请求不响应中止时，过一段时间仍是同一轮就强制放开，避免填表永久锁死直到刷新页面
  const runSeqAtStop = fillRunSeq_ACU;
  setTimeout(() => {
    if (isAutoUpdatingCard_ACU && fillRunSeq_ACU === runSeqAtStop) {
      logWarn_ACU('[状态管理] 终止填表后本轮迟迟未结束，已强制放开「正在填表」状态。');
      fillRunSeq_ACU += 1;
      _set_isAutoUpdatingCard_ACU(false);
    }
  }, TABLE_FILL_STOP_FORCE_RELEASE_MS_ACU);
}

export function getTableFillStopSeq_ACU(): number {
  return tableFillStopSeq_ACU;
}

export function isTableFillRunCurrent_ACU(run: number | undefined): boolean {
  return run === undefined || run === fillRunSeq_ACU;
}

/**
 * 「正在填表」置位后补锁存：从 seq 记下之后点过「终止」（如手动填表的清理阶段），就按本轮已终止处理，
 * 免得一次性停止标记在置位前被宿主新生成或新一轮前置检查复位，终止被悄悄撤销。
 */
export function latchTableFillStopRequestedSince_ACU(seq: number): void {
  if (isAutoUpdatingCard_ACU && tableFillStopSeq_ACU !== seq) tableFillStopLatched_ACU = true;
}

/** 填表是否已被要求终止（宿主停止生成的一次性信号，或本轮内用户点过「终止」）。 */
export function isTableFillStopRequested_ACU(): boolean {
  return wasStoppedByUser_ACU || tableFillStopLatched_ACU;
}
export function _set_manualExtraHint_ACU(v: any) { manualExtraHint_ACU = v; }
export function getAutoFillStopEpoch_ACU(): number { return autoFillStopEpoch_ACU; }
export function _set_wasStoppedByUser_ACU(v: any) {
  wasStoppedByUser_ACU = v;
  if (v === true) autoFillStopEpoch_ACU += 1;
}
export function _set_autoFillDebounceTimer_ACU(v: any) { autoFillDebounceTimer_ACU = v; }
/**
 * 作废在途的自动填表防抖定时器。
 * 背景：定时器只在同类事件（下一次 handleNewMessageDebounced）里被 clearTimeout 覆盖，
 * CHAT_CHANGED 链不清它——切聊天后 500ms 窗口内到期的旧定时器会在新聊天上跑填表，
 * 且旧事件缺 message_id 时没有 intent 可校验，只能落到「末楼 - 1」兜底。CHAT_CHANGED
 * 同步段必须显式清一次。
 */
export function clearAutoFillDebounce_ACU(): void {
  if (autoFillDebounceTimer_ACU !== null && autoFillDebounceTimer_ACU !== undefined) {
    try { clearTimeout(autoFillDebounceTimer_ACU); } catch { /* 宿主计时器句柄异常时忽略 */ }
    _set_autoFillDebounceTimer_ACU(null);
  }
}
export function _set_chatMutationDebounceTimer_ACU(v: any) { chatMutationDebounceTimer_ACU = v; }
