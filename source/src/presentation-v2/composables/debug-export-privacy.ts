import { getUiBridge } from '../../ui-bridge/runtime-context';
import { extractLogHttpStatus, resolveLogErrorHint, type LogErrorHintEntry } from './log-error-hints';

export type DebugPrivacyMode = 'private' | 'full';

export interface DebugLogRecord extends LogErrorHintEntry {
  timestamp: number;
}

const VALID_CUSTOM_API_FORMATS = new Set([
  'openai_compat',
  'openai_responses',
  'claude_messages',
  'gemini_interactions',
  'gemini_generate_content',
]);

function normalizeCustomApiFormat(raw: string): string {
  const value = String(raw || '').trim();
  return VALID_CUSTOM_API_FORMATS.has(value) ? value : 'openai_compat';
}

const NSFW_WORDS = /色情|成人內容|成人内容|性愛|性爱|做愛|做爱|性行為|性行为|性交|手淫|自慰|口交|肛交|\b(?:nsfw|porn(?:ography|ographic)?|erotic(?:a)?|sex scenes?|explicit sex|sexual intercourse|oral sex|anal sex|masturbat(?:e|es|ed|ing|ion)|blowjobs?|orgasms?)\b/i;

function checkVisibleChatForNsfwKeywords(): 'matched' | 'no_match' | 'not_checked' {
  try {
    const bridge = getUiBridge();
    if (!bridge) return 'not_checked';
    const messages = bridge.runtime.services.host.getChat();
    let checked = false;
    for (const message of messages) {
      if (message.is_system || message.role === 'system' || message.role === 'tool') continue;
      const text = message.mes;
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

function summarizeRequest(body: unknown) {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  const messages = Array.isArray(record.messages) ? record.messages : [];
  const roles = { system: 0, developer: 0, user: 0, assistant: 0, tool: 0, other: 0 };
  for (const message of messages) {
    const role: unknown = message && typeof message === 'object' ? (message as Record<string, unknown>).role : undefined;
    if (role === 'system' || role === 'developer' || role === 'user' || role === 'assistant' || role === 'tool') {
      roles[role] += 1;
    } else {
      roles.other += 1;
    }
  }
  return {
    messageCount: messages.length,
    roles,
    toolCount: Array.isArray(record.tools) ? record.tools.length : 0,
    stream: typeof record.stream === 'boolean' ? record.stream : undefined,
    custom_api_format: typeof record.custom_api_format === 'string'
      ? normalizeCustomApiFormat(record.custom_api_format)
      : undefined,
    max_tokens: finiteNumber(record.max_tokens),
    temperature: finiteNumber(record.temperature),
    top_p: finiteNumber(record.top_p),
  };
}

function summarizeWorldbook(scan: unknown) {
  if (!scan || typeof scan !== 'object') return null;
  const record = scan as Record<string, unknown>;
  return {
    entryCount: finiteNumber(record.entryCount),
    userEnabledCount: finiteNumber(record.userEnabledCount),
    constantCount: finiteNumber(record.constantCount),
    forcedCount: finiteNumber(record.forcedCount),
    baseScanLen: finiteNumber(record.baseScanLen),
    chatLen: finiteNumber(record.chatLen),
    triggeredCount: finiteNumber(record.triggeredCount),
    shouldUseWorker: typeof record.shouldUseWorker === 'boolean' ? record.shouldUseWorker : undefined,
    via: record.via === 'worker' || record.via === 'main' ? record.via : undefined,
    timestamp: finiteNumber(record.timestamp),
  };
}

const SAFE_LOG_TAGS = new Set([
  'API', 'SQL', 'ORM', 'ACU-V2', 'UDB-V3', 'ChatGateway', 'SqlTableService', 'WorldbookGateway',
  'V2 Persist', '导入', '填表', '剧情推进', '正文优化', '条件模板', 'Agent世界书', '全局',
  '插件启动', 'API预设', 'SettingsDomain', 'HostEventRouter', 'UnbirthDB', 'AiGateway',
]);

function summarizeLog(entry: DebugLogRecord) {
  const tag = entry.tag ?? '';
  return {
    time: new Date(entry.timestamp).toISOString(),
    level: entry.level,
    tag: SAFE_LOG_TAGS.has(tag) ? tag : undefined,
    hint: resolveLogErrorHint(entry)?.id,
    httpStatus: entry.level === 'error' ? extractLogHttpStatus(entry.message) ?? undefined : undefined,
  };
}

export function buildPrivateDebugSections(
  logs: DebugLogRecord[],
  settings: Record<string, unknown> | null | undefined,
  tableData: Record<string, unknown> | null | undefined,
  request: unknown,
  worldbookScan: unknown,
) {
  const tables: Record<string, { rows: number; columns: number }> = {};
  let tableIndex = 0;
  for (const [key, table] of Object.entries(tableData ?? {})) {
    if (key === 'mate') continue;
    const sheet = table && typeof table === 'object' ? (table as Record<string, unknown>) : null;
    const content = Array.isArray(sheet?.content) ? sheet.content : [];
    const firstRow = Array.isArray(content[0]) ? content[0] : [];
    tables[`table_${++tableIndex}`] = {
      rows: Math.max(0, content.length - 1),
      columns: firstRow.length,
    };
  }

  const promptTemplateSettings = settings?.promptTemplateSettings && typeof settings.promptTemplateSettings === 'object'
    ? (settings.promptTemplateSettings as Record<string, unknown>)
    : null;

  return {
    settingsSnapshot: {
      autoUpdateEnabled: settings?.autoUpdateEnabled === true,
      autoUpdateFrequency: finiteNumber(settings?.autoUpdateFrequency),
      autoUpdateThreshold: finiteNumber(settings?.autoUpdateThreshold),
      updateBatchSize: finiteNumber(settings?.updateBatchSize),
      skipUpdateFloors: finiteNumber(settings?.skipUpdateFloors),
      tableFillNativeToolsEnabled: settings?.tableFillNativeToolsEnabled === true,
      promptTemplateEnabled: promptTemplateSettings?.enabled === true,
    },
    worldbookDebug: summarizeWorldbook(worldbookScan),
    lastApiBody: summarizeRequest(request),
    logs: logs.map(summarizeLog),
    tables,
    nsfwKeywordCheck: checkVisibleChatForNsfwKeywords(),
  };
}
