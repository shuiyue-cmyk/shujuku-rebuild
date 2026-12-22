import { getChatArray_ACU } from '../../services/ui-bridge/table-viz-bridge';
import type { LogEntry } from '../../services/ui-bridge/core-bridge';
import { normalizeCustomApiFormat_ACU } from '../../services/ui-bridge/runtime-settings-bridge';
import { extractLogHttpStatus, resolveLogErrorHint } from './log-error-hints';

export type DebugPrivacyMode = 'private' | 'full';

const NSFW_WORDS = /色情|成人內容|成人内容|性愛|性爱|做愛|做爱|性行為|性行为|性交|手淫|自慰|口交|肛交|\b(?:nsfw|porn(?:ography|ographic)?|erotic(?:a)?|sex scenes?|explicit sex|sexual intercourse|oral sex|anal sex|masturbat(?:e|es|ed|ing|ion)|blowjobs?|orgasms?)\b/i;

function checkVisibleChatForNsfwKeywords(): 'matched' | 'no_match' | 'not_checked' {
  try {
    let checked = false;
    for (const message of getChatArray_ACU()) {
      if (message?.is_system || message?.role === 'system' || message?.role === 'tool') continue;
      const text = message?.mes;
      if (typeof text !== 'string' || !text.trim()) continue;
      checked = true;
      if (NSFW_WORDS.test(text.normalize('NFKC'))) return 'matched';
    }
    return checked ? 'no_match' : 'not_checked';
  } catch {
    return 'not_checked';
  }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function summarizeRequest(body: any) {
  if (!body || typeof body !== 'object') return null;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const roles = { system: 0, developer: 0, user: 0, assistant: 0, tool: 0, other: 0 };
  for (const message of messages) {
    const role: unknown = message?.role;
    if (role === 'system' || role === 'developer' || role === 'user' || role === 'assistant' || role === 'tool') roles[role]++;
    else roles.other++;
  }
  return {
    messageCount: messages.length,
    roles,
    toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
    stream: typeof body.stream === 'boolean' ? body.stream : undefined,
    custom_api_format: typeof body.custom_api_format === 'string' ? normalizeCustomApiFormat_ACU(body.custom_api_format) : undefined,
    max_tokens: finiteNumber(body.max_tokens),
    temperature: finiteNumber(body.temperature),
    top_p: finiteNumber(body.top_p),
  };
}

function summarizeWorldbook(scan: any) {
  if (!scan || typeof scan !== 'object') return null;
  return {
    entryCount: finiteNumber(scan.entryCount),
    userEnabledCount: finiteNumber(scan.userEnabledCount),
    constantCount: finiteNumber(scan.constantCount),
    forcedCount: finiteNumber(scan.forcedCount),
    baseScanLen: finiteNumber(scan.baseScanLen),
    chatLen: finiteNumber(scan.chatLen),
    triggeredCount: finiteNumber(scan.triggeredCount),
    shouldUseWorker: typeof scan.shouldUseWorker === 'boolean' ? scan.shouldUseWorker : undefined,
    via: scan.via === 'worker' || scan.via === 'main' ? scan.via : undefined,
    timestamp: finiteNumber(scan.timestamp),
  };
}

const SAFE_LOG_TAGS = new Set([
  'API', 'SQL', 'ORM', 'ACU-V2', 'ChatGateway', 'SqlTableService', 'WorldbookGateway',
  'V2 Persist', '导入', '填表', '剧情推进', '正文优化', '条件模板', 'Agent世界书', '全局',
]);

function summarizeLog(entry: LogEntry) {
  return {
    time: new Date(entry.timestamp).toISOString(),
    level: entry.level,
    tag: SAFE_LOG_TAGS.has(entry.tag) ? entry.tag : undefined,
    hint: resolveLogErrorHint(entry)?.id,
    httpStatus: entry.level === 'error' ? extractLogHttpStatus(entry.message) ?? undefined : undefined,
  };
}

export function buildPrivateDebugSections(
  logs: LogEntry[],
  settings: any,
  tableData: Record<string, any> | null,
  request: unknown,
  worldbookScan: unknown,
) {
  const tables: Record<string, { rows: number; columns: number }> = {};
  let tableIndex = 0;
  for (const [key, table] of Object.entries(tableData ?? {})) {
    if (key === 'mate') continue;
    const content = Array.isArray(table?.content) ? table.content : [];
    tables[`table_${++tableIndex}`] = {
      rows: Math.max(0, content.length - 1),
      columns: Array.isArray(content[0]) ? content[0].length : 0,
    };
  }

  // 日志、表名和请求字段都可能回显原文。隐私导出只构造选定的诊断值，避免遗漏新的文本字段。
  return {
    settingsSnapshot: {
      autoUpdateEnabled: settings?.autoUpdateEnabled === true,
      autoUpdateFrequency: finiteNumber(settings?.autoUpdateFrequency),
      autoUpdateThreshold: finiteNumber(settings?.autoUpdateThreshold),
      updateBatchSize: finiteNumber(settings?.updateBatchSize),
      skipUpdateFloors: finiteNumber(settings?.skipUpdateFloors),
      tableFillNativeToolsEnabled: settings?.tableFillNativeToolsEnabled === true,
      promptTemplateEnabled: settings?.promptTemplateSettings?.enabled === true,
    },
    worldbookDebug: summarizeWorldbook(worldbookScan),
    lastApiBody: summarizeRequest(request),
    logs: logs.map(summarizeLog),
    tables,
    nsfwKeywordCheck: checkVisibleChatForNsfwKeywords(),
  };
}
