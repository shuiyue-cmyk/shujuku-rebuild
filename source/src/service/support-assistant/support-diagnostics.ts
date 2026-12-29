/**
 * AI 客服脱敏诊断采集器。
 * 严禁包含 API Key、鉴权头、URL 凭据参数或聊天正文内容。
 */
import { currentChatFileIdentifier_ACU, settings_ACU } from '../runtime/state-manager';
import { getLogCountsByLevel_ACU, getRecentLogs_ACU, maskSensitiveText_ACU, type LogEntry } from '../../shared/log-buffer';
import { getAcuHostKind, readCachedAcuTauriVersion_ACU } from '../../shared/host-bridge';
import { isLocalRecallActive_ACU } from '../../shared/decision-recall-defaults';
import { isDecisionRecallStandaloneActive_ACU, normalizeDecisionRecallSettings_ACU } from '../decision-recall/decision-recall-settings';
import { resolveApiConfigByPreset_ACU } from '../settings/api-preset-service';
import { readTokenSavingsSettings_ACU } from '../optimization/token-savings-settings';

export interface SupportErrorHintSummary_ACU {
  id: string;
  summary: string;
  steps: string[];
}

export interface SupportOfflineErrorItem_ACU {
  timestamp: string;
  tag: string;
  message: string;
  hint: SupportErrorHintSummary_ACU | null;
}

export interface SupportDiagnosticsOptions_ACU {
  uiModeLabel?: string;
  resolveErrorHint?: (entry: Pick<LogEntry, 'level' | 'tag' | 'message'>) => SupportErrorHintSummary_ACU | null;
  maxLogs?: number;
}

export interface SupportDiagnosticsSnapshot_ACU {
  text: string;
  errorCount: number;
  warnCount: number;
  recentErrors: SupportOfflineErrorItem_ACU[];
}

/** 仅保留协议 + 主机 + 路径前缀，绝不暴露用户名密码、查询参数或完整令牌路径。 */
export function sanitizeEndpointForDiagnostics_ACU(rawUrl: unknown): string {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) return '未配置';
  try {
    const parsed = new URL(raw);
    const cleanPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.slice(0, 64) : '';
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return '格式待检查';
  }
}

export function scrubDiagnosticText_ACU(raw: unknown, maxLen = 280): string {
  const masked = maskSensitiveText_ACU(String(raw ?? ''))
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***')
    .replace(/\b(sk|rk|pk|gsk|xai)-[A-Za-z0-9_-]{8,}\b/g, '$1-***')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, 'AIza***')
    .replace(/([?&](?:key|api_key|apikey|token|secret|access_token)=)[^&\s]+/gi, '$1***')
    .replace(/\s+/g, ' ')
    .trim();
  if (masked.length <= maxLen) return masked;
  return `${masked.slice(0, maxLen)}…`;
}

function getExtensionVersion_ACU(): string {
  try {
    return String((globalThis as any).__ACU_EXTENSION_VERSION__ || '').trim() || '未知';
  } catch {
    return '未知';
  }
}

function formatClock_ACU(ts: number): string {
  try {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '--:--:--';
  }
}

export function collectRecentOfflineErrors_ACU(
  resolveErrorHint?: (entry: Pick<LogEntry, 'level' | 'tag' | 'message'>) => SupportErrorHintSummary_ACU | null,
  limit = 6,
): SupportOfflineErrorItem_ACU[] {
  const logs = getRecentLogs_ACU(200);
  const errors = logs.filter(entry => entry.level === 'error').slice(-limit).reverse();
  return errors.map(entry => ({
    timestamp: formatClock_ACU(entry.timestamp),
    tag: scrubDiagnosticText_ACU(entry.tag || '通用', 40),
    message: scrubDiagnosticText_ACU(entry.message, 220),
    hint: resolveErrorHint ? resolveErrorHint(entry) : null,
  }));
}

export function buildSupportDiagnostics_ACU(options: SupportDiagnosticsOptions_ACU = {}): SupportDiagnosticsSnapshot_ACU {
  const s = settings_ACU || ({} as any);
  const resolvedApi = resolveApiConfigByPreset_ACU('');
  const apiCfg = resolvedApi?.apiConfig || s.apiConfig || {};
  const decisionRecall = normalizeDecisionRecallSettings_ACU(s.decisionRecallSettings);
  const tokenSavings = readTokenSavingsSettings_ACU();
  const counts = getLogCountsByLevel_ACU();
  const maxLogs = Math.max(1, Math.min(30, options.maxLogs ?? 12));

  const recentLogs = getRecentLogs_ACU(250)
    .filter(entry => entry.level === 'error' || entry.level === 'warn')
    .slice(-maxLogs);
  const recentErrors = collectRecentOfflineErrors_ACU(options.resolveErrorHint, 5);

  const lines: string[] = [
    '【环境与界面状态】',
    `- 插件版本：UnbirthDB ${getExtensionVersion_ACU()}`,
    `- 宿主环境：${getAcuHostKind()}（版本：${readCachedAcuTauriVersion_ACU() || '未知'}）`,
    `- 界面模式：${options.uiModeLabel || '未知'}`,
    `- 当前聊天状态：${currentChatFileIdentifier_ACU ? '已加载聊天' : '未加载聊天'}`,
    '',
    '【当前通用 API 摘要（已脱敏）】',
    `- 活动预设：${String(s.defaultApiPresetName || '当前配置')}`,
    `- 端点摘要：${sanitizeEndpointForDiagnostics_ACU(apiCfg.url)}`,
    `- 模型名称：${String(apiCfg.model || '未配置')}`,
    `- 接口协议：${String(apiCfg.customApiFormat || 'openai_compat')}`,
    `- 发送方式：${apiCfg.sendChannel === 'direct' ? '数据库直接发送' : '经酒馆转接发送'}`,
    `- 流式输出：${apiCfg.streamingEnabled === true ? '开启' : '关闭'}`,
    `- 非预填充支持：${resolvedApi?.nonPrefillSupport === true ? '开启' : '关闭'}`,
    `- 公益站兼容：${resolvedApi?.publicServiceMode === true ? '开启' : '关闭'}`,
    `- 需要时格式化输出：${resolvedApi?.jsonFormatOutput === true ? '开启' : '关闭'}`,
    '',
    '【核心功能开关状态】',
    `- 自动更新：${s.autoUpdateEnabled !== false ? '开启' : '关闭'}（频率=${s.autoUpdateFrequency ?? 1}，上下文=${s.autoUpdateThreshold ?? 3}，批处理=${s.updateBatchSize ?? 3}，跳过最新=${s.skipUpdateFloors ?? 0}，原生工具提交=${s.useNativeToolCall === true ? '开启' : '关闭'}）`,
    `- 剧情推进：${s.plotSettings?.enabled === true ? '开启' : '关闭'}${isDecisionRecallStandaloneActive_ACU(decisionRecall) ? '（当前因纪要召回单独模式而暂停）' : ''}`,
    `- 纪要召回：${decisionRecall.enabled ? `开启（引擎=${decisionRecall.engine === 'local' ? '本地算法' : '决策模型'}，模式=${decisionRecall.mode}）` : '关闭'}`,
    `- 决策预设绑定：Agent=${s.agentChoiceSettings?.decisionPresetId ? '已绑定' : '未选择'}，纪要召回=${decisionRecall.decisionPresetId ? '已绑定' : '未选择'}，替换前判定=${s.contentOptimizationSettings?.decisionGate?.decisionPresetId ? '已绑定' : '未选择'}`,
    `- 交火模式（向量索引）：${s.summaryVectorIndexModeDefault === true ? '开启' : '关闭'}${isLocalRecallActive_ACU(decisionRecall) ? '（本地召回生效中，自动检索与索引更新已暂停）' : ''}`,
    `- Agent 世界书接管：${s.agentWorldbookControl?.enabled === true ? `开启（模式=${s.agentWorldbookControl?.mode || '未知'}）` : '关闭'}`,
    `- 智能续写页：${s.continuationPageEnabled !== false ? '开启' : '关闭'}`,
    `- 正文替换：${s.contentOptimizationSettings?.enabled === true ? '开启' : '关闭'}`,
    `- Token 节省：${tokenSavings.enabled ? `开启（自动纪要压缩=${tokenSavings.autoChronicle ? '开启' : '关闭'}）` : '关闭'}`,
    '',
    `【近期运行日志（累计 Error=${counts.error || 0}，Warn=${counts.warn || 0}）】`,
  ];

  if (recentLogs.length === 0) {
    lines.push('- 近期无 Error 或 Warn 记录。');
  } else {
    for (const entry of recentLogs) {
      const hint = entry.level === 'error' && options.resolveErrorHint ? options.resolveErrorHint(entry) : null;
      const msg = scrubDiagnosticText_ACU(entry.message, 200);
      const hintPart = hint ? ` | 规则研判：${hint.summary}` : '';
      lines.push(`- [${formatClock_ACU(entry.timestamp)}] [${entry.level.toUpperCase()}] [${scrubDiagnosticText_ACU(entry.tag || '通用', 32)}] ${msg}${hintPart}`);
    }
  }

  return {
    text: lines.join('\n'),
    errorCount: counts.error || 0,
    warnCount: counts.warn || 0,
    recentErrors,
  };
}
